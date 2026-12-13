# Запуск автора и читателя через ядро

Эта страница — для оператора проекта, где ядро CoLabus 2.0.3-pre.10 уже установлено полной установкой
(`README.md`, раздел «Как установить в проект»). Все команды выполняются из корня проекта. Каждая команда
этой страницы проверена тестом на проекте-образце; если код изменится, а страница нет, тест станет красным.

Значения в угловых скобках замените своими: `<HOST>` — абсолютный путь к основному checkout проекта,
`<WORKTREE>` — рабочее дерево задачи (основной checkout или git worktree), `<STREAM>` — имя потока задачи
(строчные буквы, цифры и дефис), `<BRANCH>` — ветка, на которой идёт работа, `<OWNER>` — имя оператора,
`<NAME>` — имя запуска (до 64 знаков: буквы, цифры, точка, дефис, подчёркивание), `<TASK>` — идентификатор задачи,
`<TASK-FILE>` — файл задачи, который получает исполнитель, `<TIER>` — ярус задачи от `T1` до `T9`,
`<CLIENT>`, `<MODEL>`, `<EFFORT>` — клиент, модель и усилие, `<N>` и `<CODE>` — номер строки совета и причина
выбора (раздел 6), `<CLIENT-COMMAND>` — команда самого клиента.
`<PREVIOUS-SHA>` — полный SHA из реестра кандидатов до commit задачи; `<LINKED-BRANCH>` и
`<LINKED-WORKTREE>` — новая ветка и абсолютный путь нового linked worktree.

## 1. Рабочая папка запусков

Запускайте обёртку из хоста, в котором установлен `protocol-manifest.json`, или из его linked worktree. Из обычной
подпапки обёртка найдёт корень по этому файлу. Вложенный git-репозиторий без собственного ядра получает один отказ
`HOST_KERNEL_NESTED host=... nested=...`: используйте worktree хоста или установите ядро в отдельный репозиторий.

Каждый запуск получает свою временную папку в корне работ. Корень берётся из `PROTOCOL_WORK_ROOT`, иначе из ключа
`workRoot` файла `protocol-manifest.json`, иначе это папка временных файлов ядра в корне диска проекта. Корень на системном диске
запуск отклоняет: задайте `PROTOCOL_WORK_ROOT` на другом диске, а на машине с одним диском — ещё и
`PROTOCOL_WORK_ROOT_ON_SYSTEM_DRIVE=1`.

Установщик печатает `work-root:` с проверенным физическим путём. `NOT READY` называет причину и действие оператора:
создать папку на несистемном диске и задать её через `PROTOCOL_WORK_ROOT` либо `workRoot`. Установщик папку не создаёт.

## 2. Реестр клиентов (один раз на машине)

```powershell
node .ai/bin/protocol.cjs registry check --root <HOST>
```

Полная установка и обновление создают отсутствующий пустой реестр `.ai/docs/clients.json` (схема `clients/1`) в основном
checkout; `--stay-in-target` пропускает запись вне цели. Команда выше проверяет пустой или настроенный
реестр без изменения байтов. Если она сообщает `CLIENT_REGISTRY_MISSING`, создайте отсутствующий файл:

```powershell
node .ai/bin/protocol.cjs registry init --root <HOST>
```

Создание печатает `CLIENT_REGISTRY_CREATED`. Повторный init всегда отказывает `CLIENT_REGISTRY_EXISTS`,
включая пустой или повреждённый файл, и называет команду check; исходные байты сохраняются.
Проверка печатает `CLIENT_REGISTRY_VALID`, не меняет файл и не запускает клиентов; после неё используйте существующие
записи. Это проверка формата, наличие и работу клиента проверяют отдельно. Реестр не коммитят: это
файл владельца машины, он обслуживает все worktree проекта. Затем впишите каждого клиента, которым будете
пользоваться. У записи двенадцать обязательных ключей; `present: true` ставьте только после проверки, что клиент
установлен и отвечает. Образец записи для Codex CLI:

```json
{
  "schema": "clients/1",
  "clients": {
    "codex": {
      "binary": "codex",
      "present": true,
      "version": "<codex-version>",
      "verifiedOn": "<YYYY-MM-DD>",
      "source": "codex --version; codex exec --help",
      "command": ["codex", "exec", "-m", "{model}", "--skip-git-repo-check", "-C", "{workdir}", "{message}"],
      "model": { "how": "flag" },
      "effort": { "how": "config", "values": ["low", "medium", "high"] },
      "env": {},
      "resume": { "command": null },
      "usage": "codex-tokens",
      "failureModes": []
    }
  }
}
```

## 3. Строка задачи в реестре кандидатов

После установки на чистой установочной ветке сначала сохраните результат в Git. Проверьте staged diff:
в commit должны войти файлы ядра и `.gitattributes`, без посторонних изменений проекта и секретов.
Реестр клиентов и runtime остаются игнорируемыми. Только commit переносит правила `eol=lf` банка и его
измерений в будущие linked worktree: незакоммиченные атрибуты основного checkout в них не действуют.
До этого шага не создавайте linked worktree для запусков ядра.

```powershell
git add -- .
git diff --cached --check
git commit -m "Install CoLabus kernel"
```

Запуск проходит шлюз: у потока должна быть живая строка в `.ai/runtime/CANDIDATES.md` основного checkout.
Установщик создаёт отсутствующий пустой каркас; существующие строки сохраняет. Форма и правила находятся в
`docs/ops/CANDIDATES-TEMPLATE.md`. На staff-компьютере установщик не создаёт runtime-состояние.
Строку добавляет команда; она берёт полный sha ветки из git:

```powershell
node .ai/bin/ops-tools/cand-add.cjs <STREAM> "<заметка>" --branch <BRANCH> --owner <OWNER>
```

Ответ `ok <sha>` — строка записана со статусом `building`; повтор для того же потока отвечает `exists`.

## 4. Запуск автора

```powershell
node docs/ops/launch-wrapper.cjs run --stream <STREAM> --task <TASK> --owner <OWNER> --name <NAME> --worktree <WORKTREE> --pin-files <TASK-FILE> --launch-role author --role implementer --tier <TIER> --client <CLIENT> --model <MODEL> --effort <EFFORT> --choice-rank <N> --choice-reason <CODE> -- <CLIENT-COMMAND>
```

Обязательны `--stream`, `--owner`, `--name` и `--worktree`; без них обёртка печатает ошибку вызова
(например `run needs --worktree`) и выходит с кодом 2. `--launch-role author` объявляет роль места, `--role` и
`--tier` — класс задачи для совета, `--client`, `--model` и `--effort` — маршрут, который вы выбрали, `--pin-files` —
файл задачи для шлюза. Обёртка захватывает поток, проверяет шлюз и реестр клиентов, запускает команду клиента,
пишет записи запуска в `.ai/runtime/` основного checkout и на любом выходе печатает итог.

Автор считается завершённым только со своим закрывающим маркером и свежей записью Evidence в журнале сессии.
Клиент, который вышел с кодом 0, но ничего не сделал, заканчивается строкой
`SEAT-END name=<NAME> class=no-work failure=seat-end-no-work` и кодом выхода 1.

## 5. Запуск читателя

```powershell
node docs/ops/launch-wrapper.cjs run --stream <STREAM> --task <TASK> --owner <OWNER> --name <NAME> --worktree <WORKTREE> --pin-files <TASK-FILE> --launch-role certifier --role reviewer --tier <TIER> --client <CLIENT> --model <MODEL> --effort <EFFORT> -- <CLIENT-COMMAND>
```

Читатель запускается той же обёрткой с `--launch-role certifier` и `--role reviewer`. По правилам протокола
читатель — модель другой семьи, чем автор. Код выхода — код команды клиента.

## 6. Совет и как ему следовать

Файл `<TASK-FILE>` должен называть область задачи. До запуска внесите в него строку `scope:` с точными путями
от корня проекта через запятую. Замените `<PROJECT-PATH>` путём изменяемого или создаваемого файла проекта:

```text
# Task T-2
scope: <PROJECT-PATH>
```

Подставьте пути своей задачи. Одного заголовка задачи недостаточно: на новом хосте без истории веток совет
отвечает `SELECTION model-top=empty reason=task-frame-unusable` и `SELECTION recovery=declare-task-scope`.
Добавьте область в тот же файл, исправьте ошибочные объявления из `unknown`. Перед commit сохраните полный
SHA текущей строки кандидата (он должен совпадать с выводом первой команды ниже) как `<PREVIOUS-SHA>`.
Затем сохраните задачу и обновите SHA кандидата штатной командой:

```powershell
git rev-parse HEAD
git add -- <TASK-FILE>
git commit -m "Declare task scope"
node docs/ops/ops-guard.cjs refresh-sha --stream <STREAM> --expected-sha <PREVIOUS-SHA> --repo "<HOST>" --file "<HOST>/.ai/runtime/CANDIDATES.md"
```

`UPDATED` означает, что SHA обновлён; `UNCHANGED` — строка уже указывает на голову ветки. После этого повторите
команду запуска с новым `<NAME>`. Без refresh после commit шлюз закономерно отвечает `STALE`.
После каждого следующего commit перед запуском повторяйте refresh с прежним SHA строки, затем заново закрепляйте
файлы запуска. `REGISTRY_CHANGED` означает, что строку уже изменил другой процесс: перечитайте её и проверьте
ветку и SHA; не подставляйте ожидаемый SHA наугад. При `CANDIDATE_REFRESH_REFUSED` остановите живые запуски
этого кандидата и проверьте его состояние, не редактируйте реестр в обход шлюза.
Scope позволяет дать совет при неизвестной базе ветки; автоматическое назначение по-прежнему требует проверенных фактов.

После commit установки и задачи можно создать новое linked worktree, в том числе при `core.autocrlf=true`:

```powershell
git -c core.autocrlf=true worktree add -b <LINKED-BRANCH> <LINKED-WORKTREE>
```

В командах автора и читателя замените `<WORKTREE>` на этот путь, дайте каждому запуску новое `<NAME>`.
Реестр клиентов и режим совета читаются из основного checkout. Старое linked worktree, созданное до commit
установки, не получает новые файлы и атрибуты автоматически: создайте новое от commit установки и задачи.

Если политика мест хоста ещё не настроена, совет показывает непустой список `SELECTION model-rank=1 ...` из банка,
но `launch-recommendation model=none reason=active-seats-unknown`: это список моделей, маршрут пока не выбран.
При отсутствующем реестре клиентов причина `input-not-single-file`; восстановите его командой раздела 2 с абсолютным
путём `<HOST>`. Проверенная лестница хоста остаётся запасным источником после выбора банка.

В режиме совета (`advise`, файл `.ai/runtime/assignment-mode.json` основного checkout; установщик создаёт его на
14 суток, если его нет) обёртка перед стартом печатает до пяти строк вида

```text
SELECTION choice-rank=1 route=<CLIENT>:<MODEL>:<EFFORT> family=<семья> payment=<оплата> price=<цена> ...
```

Совет ничего не запускает сам. Выберите строку и передайте её номер флагом `--choice-rank N`, а причину выбора —
флагом `--choice-reason CODE` (латинские буквы, цифры, дефис и подчёркивание, до 80 знаков). Если ни одна строка
не подошла, передайте `--choice-rank 0` и причину. Совет и ваш выбор записываются в запись запуска
(`.ai/runtime/<NAME>.terminal.json`, поле `selectionShadow`); если совета нет, там же стоит его причина
(`status` и `reason`).

## 7. Состояние и проверка запуска

```powershell
node docs/ops/launch-wrapper.cjs status
node docs/ops/launch-wrapper.cjs verify --name <NAME> --timeout 60
```

`status` показывает каждый запуск (`DONE`, `FAILED`, живой) и строку `RESULT … handoffPending=N`. `verify` ждёт
доказательства старта и печатает одну строку: `VERIFY-OK` (запуск жив), `VERIFY-ENDED status=DONE` (выход 0),
либо `VERIFY-REFUSED`, `VERIFY-DEAD`, `VERIFY-ENDED` с другим статусом, `VERIFY-TIMEOUT` (выход 1).

## 8. Отказы и что с ними делать

| Строка отказа | Код выхода | Что значит и что делать |
| --- | --- | --- |
| `CLIENT_REGISTRY_MISSING` | 2 | Реестра клиентов нет. Выполните `registry init` из раздела 2; отказ печатает точную команду. |
| `HOST_KERNEL_NESTED` | 2 | Вложенный git-репозиторий не имеет собственного ядра. Отказ называет host и nested; используйте worktree хоста или установите ядро в отдельный репозиторий. |
| `CLIENT_REGISTRY_EXISTS` | 2 | Файл реестра уже существует, в том числе пустой; выполните напечатанную команду `registry check` из раздела 2 и используйте существующие записи. |
| `CLIENT_UNAVAILABLE` | 2 | Клиента нет в реестре или у него не `present: true`. Впишите и проверьте клиента. |
| `CLIENT_REGISTRY_SCHEMA` | 2 | Запись реестра без обязательного ключа или с неверным типом. Сверьте её с образцом раздела 2. |
| `CLIENT_REGISTRY_JSON` | 2 | Повреждён JSON или кодировка реестра. Исправьте названный файл по образцу раздела 2, затем выполните напечатанную команду `registry check`. |
| `CLIENT_REGISTRY_CHANGED` | 3 | Реестр изменился между проверкой и стартом клиента. Не правьте реестр во время запусков. |
| `LAUNCH REFUSED by the gate` | 3 | У потока нет живой строки кандидата (`has no live candidate`) или нет файла задачи. Раздел 3. |
| `WORKROOT REFUSED` | 3 | Корень работ на системном диске или не существует. Раздел 1. |
| `SEAT-END … class=no-work` | 1 | Автор вышел без работы и без Evidence. Проверьте задачу и журнал сессии. |
| `SLOT REFUSED reason=SLOT_TIMEOUT` | 3 | Свободного места не было до `--slot-wait-min` (по умолчанию 45 минут). Повторите позже. |
| `SELECTION REFUSED needs-operator-choice` | 3 | Назначение отказалось выбрать маршрут само. Назовите `--client` и `--model` явно. |
| `ASSIGN-DEFERRED` | 4 | `--assign auto` без полномочия владельца. Запускайте с явным маршрутом. |
| `HEAD_UNREADABLE` | 2 | Голова рабочего дерева не читается. Проверьте `git -C <WORKTREE> rev-parse HEAD`. |

## 9. Открытые ограничения запуска читателей

`IDENTITY_UNAVAILABLE` означает, что идентичность процесса не подтверждена: такой запуск не считается успешным.
`STREAM-REFUSED streams=stderr` вместе с `SERVED model=- ... match=unknown` не подтверждает запрошенную модель,
даже если клиент завершился с кодом 0. Сохраните отчёт и terminal-запись для оператора; нельзя подписывать Evidence
за читателя или заменять фактическую модель запрошенной. Совместимость полного heavy gate с Node 24 и эти отказы
ещё требуют проверки на fixture-хостах под Node 22 и Node 24. Узкий прогон одного файла эту проверку не заменяет.
