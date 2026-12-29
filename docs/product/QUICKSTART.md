# Первый запуск CoLabus

Нужны Node.js 24 или новее, git и ваш проект с git. Ядро ставится из клона опубликованного продуктового
репозитория `CoLabus` на GitHub, ветка выпуска `release-2.0.3-pre.15`; путь к чужой папке на вашей машине
не нужен. Перед установкой сохраните изменения проекта коммитом; сначала просмотрите план `--dry-run`.
Замените `<project>` на путь к проекту. Установщик не коммитит результат: проверьте `git diff`.

Шесть команд для установки и первой передачи работы:

```powershell
git clone --depth 1 --branch release-2.0.3-pre.15 <адрес продуктового репозитория CoLabus> CoLabus
node CoLabus/docs/ops/kernel-install.cjs --target <project> --dry-run
node CoLabus/docs/ops/kernel-install.cjs --target <project>
# Следующие три команды — из корня вашего проекта.
node .ai/bin/protocol-session.cjs start --agent codex
node .ai/bin/protocol-validate.cjs --root .
node .ai/bin/protocol-handoff.cjs record --owner <owner>
```

Компьютер сотрудника ставится той же командой с `--host-role staff` (компьютер владельца — `--host-role owner`): роль
пишется в `protocol-manifest.json`, на компьютере сотрудника хуки не пишут журналы, замки и Evidence. Записанную роль
флаг меняет только вместе с `--confirm-host-role-change`.

Протокол требует LF. Установщик сам записывает в `.gitattributes` проекта блок `BEGIN AI COLLABORATION PROTOCOL` со
строками `AGENTS.md text eol=lf` и `CLAUDE.md text eol=lf`, поэтому при `core.autocrlf=true` (по умолчанию в Git for
Windows) вручную ничего добавлять не нужно. Проверьте `git check-attr eol -- AGENTS.md CLAUDE.md` (ответ `eol: lf`
для обоих) и закоммитьте `.gitattributes` вместе с остальным результатом установки.

Владелец ставит одну задачу в `.ai/TASK.md` и назначает роль агента. Агент читает `AGENTS.md`,
задачу, статус git и последние журналы, затем работает в её границах. Если SessionStart уже
открыл сессию, повторный `start` не нужен. `<owner>` — напечатанное имя владельца журнала,
не session id и не имя человека.

До передачи: просмотрите свой `git diff`, выполните тесты проекта, запишите в свой журнал
`.ai/worklog/<owner>.md` результат и оставшиеся вопросы с метками `Agent`, `Action`, `Result`,
`Next step`, `Open`, затем выполните `record`. Зелёный валидатор не заменяет тесты проекта.
Реализатор передаёт результат независимому ревьюеру и сам не объявляет задачу завершённой.
Для правки общих документов сначала возьмите замок по инструкции руководства.

Установка создаёт в основном checkout проекта `.ai/runtime/assignment-mode.json` в режиме совета
`advise` на 14 суток, если такого файла нет. Установка в отдельный git worktree пишет вне него только то,
что называет строка `outside-target:`; флаг `--stay-in-target` запрещает и это.

Дальше: [запуск автора и читателя](LAUNCH.md), [рабочий цикл](OPERATING.md), [руководство оператора](../../.ai/docs/PROTOCOL.md),
[установка и обновление](../../README.md). Подключения и ключи — отдельный необязательный
этап: [каналы](../ops/CHANNELS.md); ключи вводит пользователь в своём терминале.
