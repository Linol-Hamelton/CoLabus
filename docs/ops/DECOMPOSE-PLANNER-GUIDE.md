# Декомпозиция задачи с планировщиком: руководство оператора хоста

Руководство описывает весь путь одной большой задачи в проекте с установленным ядром: от родительской задачи до
собранного результата. Всё ниже сверено с кодом `.ai/bin/protocol-decompose.cjs` и его библиотек в `.ai/bin/lib/`;
команды, лимиты и коды отказов проверяет тест ядра на fixture-репозитории, поэтому руководство, разошедшееся с кодом,
делает тест красным. `<ID>` ниже — id родителя. Справка самого инструмента: `node .ai/bin/protocol-decompose.cjs --help`.

Главные гарантии:

- инструмент ничего не запускает и ничего не утверждает сам: планировщика запускает оператор по напечатанной строке,
  детей запускает `children run` только после одного утверждения владельца;
- владелец утверждает один раз: preview с его хешем и блок решения в `.ai/DECISIONS.md`;
- отказ ничего не пишет и называет код: `DECOMPOSE-REFUSED CODE WHERE: DETAIL`, выход 1; ошибка вызова —
  `DECOMPOSE-USAGE ...`, выход 2; успех — выход 0.

## 1. Путь целиком

1. Режим назначения хоста: установщик создаёт advise на 14 суток; `mode advise` (раздел 2) объявляет его вручную на срок до 7 суток.
2. Базовый коммит: родительская задача, исходники, политика выбора и скрипт приёмки (раздел 3).
3. Второй коммит: `docs/ops/decompositions/<ID>/intake.json` формы `decompose-intake/1` (раздел 4).
4. `propose`: место планировщика и запись `planner-run/1`; инструмент печатает строку запуска (раздел 5).
5. Планировщик пишет черновик `docs/ops/decompositions/<ID>.json` формы `decomposition/1`; `validate` (раздел 6).
6. `preview --save`: предложение с назначениями всех ролей и его хеш, файл preview (раздел 7).
7. Одно утверждение владельца: блок решения и `approve` (раздел 8).
8. `children run`: запуск детей; `status`; документы `result`, `accept` или `reject`, `rerun` (раздел 9).
9. `assemble`: сборка (раздел 10).
10. При нужде: `budget raise` и `close` с отдельным действием владельца (раздел 11).

Лимиты собраны в разделе 12, запрос квоты — в разделе 13, отказы по шагам — в разделе 14, пример целиком — в
разделе 15.

## 2. Режим назначения хоста

`propose`, `preview`, `approve` и `children run` спрашивают совет слоя выбора. Пока хост не объявил режим назначения,
совета нет: отсутствующий, просроченный или повреждённый файл `.ai/runtime/assignment-mode.json` основного checkout
хоста читается как `off`, и команды отказывают `DPF_ASSIGN_DISABLED`. Текст отказа называет этот файл, команду ниже
и этот раздел. Без действующего файла читатель режима остаётся выключенным.

После полной установки или обновления ядра файл уже создан установщиком в режиме advise на 14 суток, если его не было;
`--stay-in-target` пропускает эту запись при установке в linked worktree. Команда ниже объявляет режим, когда файла
нет, и продлевает объявление advise, в том числе просроченное. Существующий файл установщик сохраняет.

Объявить режим совета (advise):

```bash
node .ai/bin/protocol-decompose.cjs mode advise --by HostOwner --days 7
```

Команда пишет объявление `assignment-mode/1`: `mode` равен `advise`, `assignClasses` пуст, срок `--days` от 1 до 7
суток (по умолчанию 7). Она пишет только туда, откуда читает читатель режима: `.ai/runtime/assignment-mode.json`
основного checkout хоста или абсолютный файл из переменной `COLABUS_ASSIGNMENT_MODE_FILE`. Целое объявление advise без классов (действующее или просроченное) она продлевает, если новый срок кончается позже прежнего, и печатает `DECOMPOSE-MODE-RENEWED` с прежними `declaredBy`, `declaredAt` и `expiresAt` (PROTO-DEC-0260, пункт 6).
Любой другой существующий файл (режим `assign` или `off`, классы, `assignment-mode/2`, повреждённый) она не перезаписывает никогда и отказывает `MODE_EXISTS`: его правит или удаляет владелец. Продление — сравнение с заменой на дескрипторе, который ни с кем не делит файл: пока команда держит объявление открытым, ни одна другая программа не может его ни записать, ни заменить, ни удалить (Windows; на POSIX окно только сужено). Если байты, прочитанные через этот дескриптор, не те, что команда проверила (владелец записал или удалил файл, пока команда шла), она отказывает `MODE_EXISTS` и ничего не пишет. Запись владельца в те миллисекунды, пока команда держит файл, система не принимает: редактор сообщает, что файл занят, и владелец сохраняет ещё раз; запись, которую система приняла, команда не теряет никогда. Если объявление держит открытым другая программа, команда отказывает `MODE_PATH` и ничего не пишет.
Путь, который читатель не примет, — `MODE_PATH`. Режим `assign` эта команда не пишет: его включает владелец своим
актом (объявление `assignment-mode/2`, окно активации); в режиме advise исполнителя каждой роли называет оператор.

## 3. Шаг 1. Базовый коммит

В базовом коммите корня лежат:

- родительская задача, например `docs/ops/decompositions/<ID>/task.md` (её путь назовёт intake);
- исходники, которые прочтёт планировщик (их список назовёт intake);
- `docs/ops/selection-policy.json`, байт в байт равный политике установленного ядра (иначе `DPF_ASSIGN_REFUSED policy`);
- скрипты приёмки, которые дети назовут в `acceptance`: отрицательная команда падает на базе и проходит после работы
  ребёнка, положительная проходит на результате;
- `.ai/DECISIONS.md` хоста (блок утверждения можно добавить позже, до `approve`).

Хеш этого коммита — `BASE` всех следующих шагов.

## 4. Шаг 2. Intake

Второй коммит добавляет `docs/ops/decompositions/<ID>/intake.json` формы `decompose-intake/1`. Инструмент читает его
только из закоммиченного HEAD, никогда из рабочего дерева; лишнее поле — отказ `DPF_FACTS`. Поля:

| Поле | Что это |
| --- | --- |
| `schema` | `decompose-intake/1` |
| `taskFile` | путь родительской задачи в базе |
| `parent` | родитель без `contractHash`: `id`, `package`, `base` (хеш `BASE`), `risk`, `scope`, `forbidden`, `requirements`, `budget` писателей и другие поля формы родителя |
| `sources` | от 1 до 256 путей базы, которые получит планировщик |
| `budget` | `execution-budget/1`: попытки и раунды писателей, старты читателей и исправителей, токены и минуты на ребёнка и всего, `concurrency` |
| `envelope` | `roles`, `risks`, `tiers`, `billing`, `worktreeRoot` (абсолютный канонический каталог рабочих деревьев детей, должен существовать) и `integrationBranch`; `risks` и `tiers` называют класс каждой части: он считается по её путям, как у целой задачи (программный код — `A`), и preview отказывает, если конверт его не называет |
| `estimates` | от 2 до 8 строк `{ child, tokens, minutes }`: id детей и оценки задаются до ответа планировщика, планировщик обязан назвать детей этими id |
| `reserved` | резерв токенов и минут сверх оценок |
| `lineage` | от 1 до 8 семейств моделей оператора и интегратора: ни один читатель не берётся из них |

## 5. Шаг 3. propose

```bash
node .ai/bin/protocol-decompose.cjs propose --task-file docs/ops/decompositions/<ID>/task.md --quota-request Q --choice-rank N --root .
```

`propose` находит единственный закоммиченный intake, который называет эту задачу, и спрашивает слой выбора место
планировщика (роль architect). В режиме advise без `--choice-rank` он печатает список (`DECOMPOSE-CHOICE ... rank=N`) и
отказывает `DPF_ASSIGN_REFUSED planner`; оператор называет ранг. В режиме assign ранг 1 берёт движок, а `--choice-rank`
— `DPF_ASSIGN_OVERRIDE`. Результат — `docs/ops/decompositions/<ID>/planner-run.json` (`planner-run/1`) и строка

```text
DECOMPOSE-PROPOSE parent=ID run=... status=planning planner=CLIENT:MODEL:EFFORT family=F rank=N named=operator resumed=no ndpf=excluded-operator-named
```

На stderr печатается строка запуска `DECOMPOSE-PLANNER-LAUNCH node .ai/bin/ops-tools/author-launch.cjs ...`: по ней
оператор запускает планировщика сам. Повтор `propose` той же задачи, базы и корня возобновляет запись и не сбрасывает её
(`resumed=yes`); запись другого ключа — `DPF_PARENT_DRIFT`. Запись с `named=engine` от более ранней версии команды
отклоняют (`DPF_FACTS`, `written by an earlier version`): повторить `propose` без `--choice-rank`, он сохранит того же планировщика
и запишет его как `operator`, а такая запись не входит в показатель назначения. Семейство планировщика входит в lineage: читатели его исключают.

## 6. Шаг 4. Ответ планировщика и validate

Планировщик отвечает записью `decomposition/1`: `revision` 1, пустой `ledger`, все состояния `planned`, от 2 до 8 детей
глубины 1 с id из `estimates`, у каждого `goal`, `readSet`, `writeSet`, `dependsOn`, `covers`, `acceptance` (положительные и
отрицательные команды `node` к закоммиченным скриптам), `complexity` из шести чисел 0..2, `author.minTier`, `marker`.
Семейства до назначения пишутся как `{ "value": null, "reason": "..." }`. Оператор кладёт ответ в
`docs/ops/decompositions/<ID>.json` корня (коммитить не нужно) и проверяет его:

```bash
node .ai/bin/protocol-decompose.cjs validate docs/ops/decompositions/<ID>.json --base BASE --root .
```

`DECOMPOSE-OK ... contractHash=...` — черновик годен; любой отказ проверки записи (раздел 14) возвращается планировщику
одним пакетом исправления; второй негодный ответ — `DPF_PLAN_INVALID`, третьего запуска планировщика нет.

## 7. Шаг 5. preview и файл preview

```bash
node .ai/bin/protocol-decompose.cjs preview docs/ops/decompositions/<ID>.json --quota-request Q --choice CHILD:ROLE=RANK ... --save --root .
```

preview строит `decompose-preview/1`: для каждого ребёнка и роли (author, fixer, reviewer, а для риска A и kernel ещё
certifier) — класс, риск, ярус, шесть факторов сложности и назначение (клиент, модель, усилие). В режиме advise без
`--choice` на каждую роль печатаются списки и отказ `DPF_ASSIGN_REFUSED choices`; читатель всегда вне lineage и вне
семейств писателей. На stdout — одна строка канонического JSON (preview, дети, выборы), на stderr:

```text
DECOMPOSE-PREVIEW hash=PREVIEW_SHA256
DECOMPOSE-PREVIEW-FILE docs/ops/decompositions/<ID>.json.artifacts/preview-PREVIEW_SHA256.json
DECOMPOSE-APPROVE-COMMAND node .ai/bin/protocol-decompose.cjs approve ... --expect PREVIEW_SHA256 --owner OWNER --act OWNER-ACT ...
```

С `--save` stdout сохраняется байт в байт в файл рядом с записью (каталог артефактов `<ID>.json.artifacts`), имя файла
несёт хеш, который ожидает `approve`; рядом ложится `preview-PREVIEW_SHA256.time.json` (`decompose-preview-time/1`) со
временем подготовки preview. Время входит в хеш: описания детей живут 30 минут от него, поэтому preview без `--save`,
построенный заново позже, даёт другой хеш. Утверждают всегда сохранённый preview, не позже 30 минут после него. Без
`--save` вывод тот же, файлов нет. preview ничего не запускает, квоту не резервирует и запись не меняет.

## 8. Шаг 6. Одно утверждение владельца и approve

Владелец утверждает ровно то, что показал preview с хешем `PREVIEW_SHA256`: детей с их целями, областями записи,
зависимостями и командами приёмки; назначение каждой роли; бюджет (`execution-budget/1`); конверт (`envelope`: роли,
риски, ярусы, оплату, каталог рабочих деревьев, ветку интеграции); базу, хеш задачи, политику выбора.

Акт владельца — блок в закоммиченном `.ai/DECISIONS.md` корня, который читает валидатор ядра: `### DEC-NNNN` в хосте
(`### PROTO-DEC-NNNN` в самом ядре), `Status: Accepted`, правильная `Date:`, строка `Approved by:` с именем человека (не
заглушка шаблона). Блок только в рабочем дереве, другой статус, нет даты или подтверждающего, повтор номера — отказ
`DPF_APPROVAL_MISSING`. Затем оператор выполняет напечатанную команду:

```bash
node .ai/bin/protocol-decompose.cjs approve docs/ops/decompositions/<ID>.json --expect PREVIEW_SHA256 --owner OWNER --act DEC-NNNN --quota-request Q --choice CHILD:ROLE=RANK ... --preview PREVIEW_FILE --root .
```

`approve` строит preview заново и сверяет его с `--expect`; с `--preview FILE` он сначала проверяет файл: тот должен быть
байт в байт выводом preview, называть хеш `--expect`, иметь рядом файл времени и быть моложе 30 минут, иначе
`DPF_APPROVAL_STALE approve.preview`; затем preview строится заново на время этого файла. Без `--preview` preview строится
на текущее время и с хешем раньше напечатанного preview не совпадёт. Изменившиеся план,
политика, intake или назначения — `DPF_APPROVAL_STALE`: нужен новый preview и новое утверждение, а не второй approve.
Утверждённая запись становится `decomposition/2`; второй approve — `STATE`.

## 9. Шаг 7. Дети: children run, status, result, accept, reject, rerun

```bash
node .ai/bin/protocol-decompose.cjs children run docs/ops/decompositions/<ID>.json --assign advise --worktree-root WORKTREES --owner OWNER --quota-request QUOTA_FILE --choice CHILD:author=RANK --root .
```

`children run` берёт готовых детей (зависимости приняты), перед каждым запуском заново спрашивает маршрут и квоту,
создаёт рабочее дерево ребёнка `WORKTREES/ID-CHILD` на ветке `decompose/ID-CHILD` от базы и запускает место через
`.ai/bin/ops-tools/author-launch.cjs`. В режиме advise автора каждого запускаемого ребёнка называет оператор
(`--choice CHILD:author=RANK`); без него печатаются списки и отказ `DPF_ASSIGN_REFUSED choices`. `--assign auto` работает
только в режиме assign и не принимает `--choice`; объявление `assignment-mode/2` здесь читается как advise, и `--assign auto`
отказывает `DPF_ASSIGN_DISABLED`. Это закрывает только автоматический запуск: списки и ярус каждой части показывает
`preview ... --save` (раздел 7, ничего не запускает), части по этим спискам запускает команда выше. Повторный `children run` наблюдает места и никогда не запускает то же
место второй раз. `--owner` и `--worktree-root` должны совпасть с утверждением (`DPF_APPROVAL_STALE`).

`status` печатает состояние детей и строку `DECOMP-DOCUMENT-CONTRACT HASH` — хеш, который несут документы детей:

```bash
node .ai/bin/protocol-decompose.cjs status docs/ops/decompositions/<ID>.json --base BASE --root .
```

Когда место ребёнка закончило работу, оператор пишет документ результата (`child-result/1`: контракт, ребёнок, попытка,
семейство и сессия автора, база и старт, коммит и дерево, изменённые пути с blob, команды с кодами выхода, маркер) и
подаёт его командой `result`. Затем `rerun` прогоняет все команды приёмки сам: на чистом дереве коммита ребёнка и
(отрицательные) на старте; его вывод `DECOMPOSE-RERUN` переносится в документ приёмки (`child-acceptance/1`, читатель
другого семейства, `verdict`, `rerun`, `findings`), который подаётся `accept ... --run` (или `reject ... --run`):

```bash
node .ai/bin/protocol-decompose.cjs result docs/ops/decompositions/<ID>.json CHILD RESULT-FILE --base BASE --root .
node .ai/bin/protocol-decompose.cjs rerun docs/ops/decompositions/<ID>.json CHILD --base BASE --root .
node .ai/bin/protocol-decompose.cjs accept docs/ops/decompositions/<ID>.json CHILD ACCEPT-FILE --run --base BASE --root .
```

`ready`, `start` и `render` на утверждённом плане отказывают `STATE`: детей версии 2 запускает только `children run`.
`children plan`, `children start` и `children status` — прежний ручной путь записи `decomposition/1` с маршрутом
`--route CHILD=CLIENT:MODEL[:EFFORT]`; на хосте с утверждённым планом им не пользуются.

## 10. Шаг 8. Сборка: assemble

Когда все дети приняты, интегратор (семейство из `lineage`) сливает принятые коммиты детей в порядке `assembly.order` на
утверждённой ветке интеграции, прогоняет проверки сборки и пишет документ сборки (`assembly/1`: слияния с хешами
результата и приёмки, `head`, дерево, проверки с кодами выхода, семейства интегратора и планировщика). `assemble`
проверяет его по объектам git и переводит утверждённый план из `planned` прямо в `assembled`:

```bash
node .ai/bin/protocol-decompose.cjs assemble docs/ops/decompositions/<ID>.json ASSEMBLY-FILE --base BASE --root .
```

`integrate` на утверждённом плане отказывает `FAMILY`: состояние `integrating` требует известного семейства интегратора,
а на плане версии 2 оно становится известно только из документа сборки. Шаг `integrate` нужен лишь записи
`decomposition/1` прежнего ручного пути.

Собранный (`assembled`) — ещё не сертифицированный: сертификацию целого ведут внешние читатели, а не этот инструмент.

## 11. Бюджет и закрытие

`budget raise` и `close` требуют отдельного действия владельца — файла `decompose-owner-action/1` внутри корня:
`schema`, `parentId`, `workHash` (из записи), `expectedRecordHash` (хеш всей текущей записи), `action`
(`budget-raise` или `close`), `payload` (`{ budget }` или `{ reason, disposition }`), `owner`, `ownerAct` (тот же вид
акта, что для approve) и `at`. Утверждение плана не заменяет это действие. Оба хеша печатает строка:

```bash
node -e "const p=require('./.ai/bin/lib/decompose-planner.cjs'),r=JSON.parse(require('node:fs').readFileSync(process.argv[1],'utf8'));console.log('workHash='+r.control.workHash+' expectedRecordHash='+p.hash(r))" docs/ops/decompositions/<ID>.json
```

```bash
node .ai/bin/protocol-decompose.cjs budget raise docs/ops/decompositions/<ID>.json --attempts N --rounds N --total-attempts N --total-rounds N --approval ACTION-FILE --root .
node .ai/bin/protocol-decompose.cjs close docs/ops/decompositions/<ID>.json --reason TEXT --disposition abandoned --approval ACTION-FILE --root .
```

Подъём только растёт и не выходит за утверждённые потолки ресурсов; числа аргументов должны совпасть с действием
(`DPF_BUDGET_AUTH`). `close` закрывает только открытый план без живых мест (`DPF_CLOSE_RUNNING`); закрытый план
окончателен, история не удаляется. `migrate` в обычном CLI отказывает `DPF_MIGRATION`: сервиса доказательств переноса нет.

У плана `plan/1` бюджет карточки ограничивает одну карточку во всех запусках вместе, а конверт `budget.children` — все
карточки плана вместе (для починки сборки — `budget.repair`). Если строка задаёт лимит вызовов или токенов,
он действует и для карточки без такого лимита. Ноль в исходной строке для единицы, которую карточки не указывают,
равнозначен отсутствию лимита. Если положительный лимит израсходован до нуля, новый запуск невозможен.
Повторный `plan run` требует хотя бы секунду и по одной единице каждого применимого лимита.
При неизвестном числе токенов расход учитывают по вызовам и времени. Время карточки отсчитывается от её первого вызова.
Остаток времени считают в секундах. Число ходов локального исполнителя ограничено остатком вызовов карточки,
строки и общего бюджета с учётом `--max-calls`. Перед приёмкой проверяют сумму по всем запускам.
При исчерпании бюджета обычный план требует нового утверждения. Для пилота сначала сверяют настройки маршрута
с исходными, включая `maxTaskSeconds`. Если оператор занизил предел, он восстанавливает его и повторяет команду
в пределах утверждённого плана. Если и тогда бюджет исчерпан, задачу закрывают как неудачную и берут следующую.

## 12. Лимиты

| Что | Значение | Имя в коде |
| --- | --- | --- |
| Детей в плане | не меньше 2 | `LIMITS.minChildren` |
| Детей в плане | не больше 8 | `LIMITS.maxChildren` |
| Глубина | 1 | `LIMITS.depth` |
| Одновременно запущенных детей | не больше 4 (и не больше `concurrency` бюджета и лимита мест) | `LIMITS.maxRunning` |
| Задача ребёнка | не больше 65536 байт | `LIMITS.childTaskBytes` |
| Пакет исходников планировщика | не больше 100000 байт | `LIMITS.sourceBytes` |
| Минут на ребёнка | не больше 240 | `LIMITS.perChildMinutes` |
| Токенов на ребёнка | не больше 32000 | `LIMITS.perChildTokens` |
| Исходников в intake | не больше 256 | `INTAKE.sources` |
| Семейств в lineage | не больше 8 | `INTAKE.lineage` |
| Срок объявления advise | не больше 7 суток | `MODE.MAX_DAYS` |

## 13. Запрос квоты на каждом шаге

| Шаг | `--quota-request` | Что проверяется |
| --- | --- | --- |
| `propose` | имя (буквы, цифры, `. _ -`) | только форма; квота не резервируется |
| `preview` | имя | только форма; без него — `DECOMPOSE-USAGE`, выход 2 |
| `approve` | имя | только форма; в утверждение не входит |
| `children run` | абсолютный путь файла assign-quota | перед каждым запуском файл проверяется хуком квоты только на чтение; имя без файла — отказ `DPF_ASSIGN_REFUSED` с причиной `quota-request-is-not-a-quota-file` |
| строка запуска планировщика | `QUOTA-FILE` | файл квоты места планировщика у `author-launch.cjs` |

## 14. Отказы по шагам

| Шаг | Код | Что делать |
| --- | --- | --- |
| любой | `DPF_ASSIGN_DISABLED` | объявить режим advise (раздел 2); отказ на `--assign auto` вне режима assign: посмотреть части и списки `preview --save` (раздел 7) и запускать их `children run --assign advise --choice` (раздел 9) |
| `mode advise` | `MODE_EXISTS` | файл есть и это не объявление advise без классов, либо новый срок не позже прежнего, либо файл изменился, пока команда шла; такой файл правит или удаляет владелец |
| `mode advise` | `MODE_PATH` | путь объявления не принят читателем режима; запускать из основного checkout хоста или задать `COLABUS_ASSIGNMENT_MODE_FILE` вне другого checkout; либо объявление держит открытым другая программа: закрыть её и повторить команду |
| `propose`, `preview` | `DPF_FACTS` | закоммитить intake ровно одной задачи; исправить его форму; если названа запись planner-run, вернуть файл, который записал `propose`, а при `written by an earlier version` повторить `propose` (раздел 5) |
| `propose`, `preview` | `DPF_PARENT_DRIFT` | intake или planner-run другого родителя, базы или корня; не сбрасывать, завести новый родитель |
| `propose`, `preview`, `children run` | `DPF_ASSIGN_REFUSED` | назвать ранг из списка; обновить политику базы; вернуть маршрут или квоту |
| `propose`, `preview`, `children run` | `DPF_ASSIGN_OVERRIDE` | в режиме assign не давать `--choice` и `--choice-rank` |
| `preview`, `approve`, `children run` | `DPF_ASSIGN_API` | доверенные сервисы недоступны; запускать обычный CLI корня |
| `validate`, `preview` | `SCHEMA`, `DUPLICATE_KEY`, `UNKNOWN_AS_VALUE`, `MARKER` | вернуть черновик планировщику: форма, повтор ключа, неизвестное как значение, маркер |
| `validate`, `preview` | `PATH_UNSAFE`, `DEPTH`, `CHILD_COUNT`, `DUPLICATE_RECORD` | путь, глубина, число детей, повтор записи |
| `validate`, `preview` | `COVERAGE_GAP`, `SCOPE_ESCAPE`, `SCOPE_OVERLAP`, `DANGLING_DEP`, `CYCLE` | покрытие требований, область записи, пересечение писателей, зависимости |
| `validate`, `preview` | `UNVERIFIABLE_ACCEPTANCE`, `AUTHOR_FLOOR`, `ROLE_FORBIDDEN`, `FAMILY`, `BASELINE_DRIFT` | команды приёмки, нижний ярус автора, роль, семейство, база |
| `preview` | `DPF_PLAN_SIZE` | превышен лимит раздела 12 |
| повтор планировщика | `DPF_PLAN_INVALID` | второй негодный ответ: план не строится, нужен новый родитель |
| `approve` | `DPF_APPROVAL_MISSING` | закоммитить принятый блок решения с датой и человеком в `Approved by:` |
| `approve`, `children run` | `DPF_APPROVAL_STALE` | новый preview и новое утверждение; те же `--owner` и `--worktree-root` |
| `approve` | `STATE` | план уже утверждён; второго approve нет |
| `children run` | `NO_WORKTREE` | каталог рабочих деревьев утверждения доступен, имя места свободно |
| `children run` | `RUNNING_LIMIT` | дождаться конца мест; лимит раздела 12 |
| `children run`, `result`, `accept` | `DPF_WRITE_CONFLICT` | запись изменилась или занята другим писателем; повторить, убедившись, что писателя нет |
| `result` | `RESULT_UNBOUND`, `RESULT_SCOPE`, `RESULT_INCOMPLETE` | документ другого контракта или попытки, запись вне области, нет выхода |
| `accept`, `reject` | `ACCEPT_FAMILY`, `ACCEPT_NOT_RERUN`, `ACCEPT_VERDICT` | читатель другого семейства, перенести вывод `rerun`, вердикт |
| `accept`, `reject`, `result` | `COUNTER`, `REPLAY` | бюджет попыток исчерпан или документ подан повторно |
| `integrate` | `FAMILY` | на утверждённом плане `integrate` не нужен: сразу `assemble` (раздел 10) |
| `assemble` | `ASSEMBLY_ORDER`, `ASSEMBLY_DRIFT`, `ASSEMBLY_CONFLICT`, `ASSEMBLY_COVERAGE` | порядок, другие blob или head, конфликт вне путей интегратора, непокрытая проверка |
| `assemble` | `CERT_FAMILY` | интегратор из lineage, семейство планировщика из planner-run |
| `budget raise` | `DPF_BUDGET_AUTH` | отдельное действие владельца; числа равны действию; подъём монотонный |
| `close` | `DPF_CLOSE_RUNNING` | дождаться конца мест |
| `close`, `budget raise` | `DPF_APPROVAL_MISSING`, `DPF_APPROVAL_STALE` | действие владельца с текущими `workHash` и `expectedRecordHash` |
| `migrate` | `DPF_MIGRATION` | перенос записи версии 1 обычный CLI не делает |
| `children run` | `LAUNCH_REFUSED` | вход запуска ядра отказал; причина в строках `DECOMP-LAUNCH` |

## 15. Пример целиком на fixture

Пример повторяет тест ядра: он строит fixture-репозиторий, выполняет строки блоков ниже по порядку (вместо `.` после
`--root` — корень fixture, `<ID>` — `fx-guide`, вместо слов `BASE`, `PREVIEW_SHA256`, `PREVIEW_FILE`, `WORKTREES`,
`QUOTA_FILE`, `HOST_ACT` и `UNKNOWN_ACT` — их значения) и сверяет код выхода и строки после `# exit`. Совет слоя выбора, квота и место ребёнка в тесте
синтетические; запись, рабочие деревья, прогоны приёмки и все проверки ядра — настоящие. Ни один прогон примера не
считается настоящей декомпозицией.

Родитель `fx-guide` из двух детей: `guide` пишет руководство, `duties` дописывает ссылку на него в обязанности.
Базовый коммит несёт задачу `docs/ops/decompositions/<ID>/task.md`, один исходник, политику выбора, два скрипта приёмки
(положительный и отрицательный) и журнал решений хоста с принятым блоком `HOST_ACT` (`Status: Accepted`, `Date:`,
`Approved by:` в конце блока, как в шаблоне); блока `UNKNOWN_ACT` в журнале нет; второй коммит — intake с `lineage`
`anthropic` и каталогом `WORKTREES`.

<!-- guide-step mode -->
```bash
node .ai/bin/protocol-decompose.cjs propose --task-file docs/ops/decompositions/<ID>/task.md --quota-request fixture-quota --choice-rank 3 --root .   # exit 1 DPF_ASSIGN_DISABLED mode advise
node .ai/bin/protocol-decompose.cjs mode advise --by HostOwner   # exit 0 DECOMPOSE-MODE-DECLARED mode=advise
node .ai/bin/protocol-decompose.cjs mode advise --by HostOwner --days 3   # exit 1 MODE_EXISTS
```

<!-- guide-step propose -->
```bash
node .ai/bin/protocol-decompose.cjs propose --task-file docs/ops/decompositions/<ID>/task.md --quota-request fixture-quota --root .   # exit 1 DPF_ASSIGN_REFUSED --choice-rank
node .ai/bin/protocol-decompose.cjs propose --task-file docs/ops/decompositions/<ID>/task.md --quota-request fixture-quota --choice-rank 3 --root .   # exit 0 DECOMPOSE-PROPOSE family=anthropic named=operator DECOMPOSE-PLANNER-LAUNCH
```

Планировщик (место семейства anthropic) отвечает черновиком; оператор кладёт его в `docs/ops/decompositions/<ID>.json`.

<!-- guide-step validate -->
```bash
node .ai/bin/protocol-decompose.cjs validate docs/ops/decompositions/<ID>.json --base BASE --root .   # exit 0 DECOMPOSE-OK
```

<!-- guide-step preview -->
```bash
node .ai/bin/protocol-decompose.cjs preview docs/ops/decompositions/<ID>.json --quota-request fixture-quota --root .   # exit 1 DPF_ASSIGN_REFUSED DECOMPOSE-CHOICE
node .ai/bin/protocol-decompose.cjs preview docs/ops/decompositions/<ID>.json --quota-request fixture-quota --choice guide:author=1 --choice guide:fixer=1 --choice guide:reviewer=1 --choice duties:author=1 --choice duties:fixer=1 --choice duties:reviewer=1 --save --root .   # exit 0 DECOMPOSE-PREVIEW-FILE DECOMPOSE-APPROVE-COMMAND
```

Владелец читает файл preview и утверждает его блоком `HOST_ACT` (он уже в закоммиченном журнале fixture).

<!-- guide-step approve -->
```bash
node .ai/bin/protocol-decompose.cjs approve docs/ops/decompositions/<ID>.json --expect PREVIEW_SHA256 --owner HostOwner --act UNKNOWN_ACT --quota-request fixture-quota --choice guide:author=1 --choice guide:fixer=1 --choice guide:reviewer=1 --choice duties:author=1 --choice duties:fixer=1 --choice duties:reviewer=1 --preview PREVIEW_FILE --root .   # exit 1 DPF_APPROVAL_MISSING
node .ai/bin/protocol-decompose.cjs approve docs/ops/decompositions/<ID>.json --expect PREVIEW_SHA256 --owner HostOwner --act HOST_ACT --quota-request fixture-quota --choice guide:author=1 --choice guide:fixer=1 --choice guide:reviewer=1 --choice duties:author=1 --choice duties:fixer=1 --choice duties:reviewer=1 --preview PREVIEW_FILE --root .   # exit 0 DECOMPOSE-OK approve
node .ai/bin/protocol-decompose.cjs approve docs/ops/decompositions/<ID>.json --expect PREVIEW_SHA256 --owner HostOwner --act HOST_ACT --quota-request fixture-quota --choice guide:author=1 --choice guide:fixer=1 --choice guide:reviewer=1 --choice duties:author=1 --choice duties:fixer=1 --choice duties:reviewer=1 --root .   # exit 1 STATE
```

<!-- guide-step children -->
```bash
node .ai/bin/protocol-decompose.cjs children run docs/ops/decompositions/<ID>.json --assign auto --worktree-root WORKTREES --owner HostOwner --quota-request QUOTA_FILE --root .   # exit 1 DPF_ASSIGN_DISABLED preview --save advise --choice
node .ai/bin/protocol-decompose.cjs children run docs/ops/decompositions/<ID>.json --assign advise --worktree-root WORKTREES --owner HostOwner --quota-request QUOTA_FILE --root .   # exit 1 DPF_ASSIGN_REFUSED ready: guide,duties
node .ai/bin/protocol-decompose.cjs children run docs/ops/decompositions/<ID>.json --assign advise --worktree-root WORKTREES --owner HostOwner --quota-request QUOTA_FILE --choice guide:author=1 --choice duties:author=1 --root .   # exit 0 running
```

Места детей пишут и коммитят свою работу в `WORKTREES/fx-guide-guide` и `WORKTREES/fx-guide-duties` и заканчивают.

<!-- guide-step observe -->
```bash
node .ai/bin/protocol-decompose.cjs children run docs/ops/decompositions/<ID>.json --assign advise --worktree-root WORKTREES --owner HostOwner --quota-request QUOTA_FILE --root .   # exit 0 awaiting-result
node .ai/bin/protocol-decompose.cjs status docs/ops/decompositions/<ID>.json --base BASE --root .   # exit 0 DECOMP-DOCUMENT-CONTRACT
```

Оператор пишет `evidence/guide.result.json` и `evidence/duties.result.json` (контракт из строки `DECOMP-DOCUMENT-CONTRACT`).

<!-- guide-step results -->
```bash
node .ai/bin/protocol-decompose.cjs result docs/ops/decompositions/<ID>.json guide evidence/guide.result.json --base BASE --root .   # exit 0 DECOMPOSE-MOVED state=submitted
node .ai/bin/protocol-decompose.cjs result docs/ops/decompositions/<ID>.json duties evidence/duties.result.json --base BASE --root .   # exit 0 DECOMPOSE-MOVED state=submitted
node .ai/bin/protocol-decompose.cjs rerun docs/ops/decompositions/<ID>.json guide --base BASE --root .   # exit 0 DECOMPOSE-RERUN
node .ai/bin/protocol-decompose.cjs rerun docs/ops/decompositions/<ID>.json duties --base BASE --root .   # exit 0 DECOMPOSE-RERUN
```

Читатель другого семейства (mistral) пишет `evidence/guide.accept.json` и `evidence/duties.accept.json` с объектом `rerun`
из вывода `DECOMPOSE-RERUN` и вердиктом PASS.

<!-- guide-step accept -->
```bash
node .ai/bin/protocol-decompose.cjs accept docs/ops/decompositions/<ID>.json guide evidence/guide.accept.json --run --base BASE --root .   # exit 0 DECOMPOSE-MOVED state=accepted
node .ai/bin/protocol-decompose.cjs accept docs/ops/decompositions/<ID>.json duties evidence/duties.accept.json --run --base BASE --root .   # exit 0 DECOMPOSE-MOVED state=accepted
node .ai/bin/protocol-decompose.cjs integrate docs/ops/decompositions/<ID>.json --base BASE --root .   # exit 1 FAMILY integrator
```

Интегратор семейства anthropic сливает оба коммита на ветке `integrate/fx-guide` и пишет `evidence/assembly.json`.

<!-- guide-step assemble -->
```bash
node .ai/bin/protocol-decompose.cjs assemble docs/ops/decompositions/<ID>.json evidence/assembly.json --base BASE --root .   # exit 0 DECOMPOSE-MOVED state=assembled
node .ai/bin/protocol-decompose.cjs status docs/ops/decompositions/<ID>.json --base BASE --root .   # exit 0 state=assembled
```

Второй fixture того же вида проходит те же шаги до `approve`, затем поднимает бюджет и закрывает план. Оператор печатает
хеши строкой раздела 11 и пишет `evidence/raise.json` (`budget-raise`, писатели 3 и 4 попытки, 3 и 6 раундов: ниже
`R_CHILD` = 3 и `R_TOTAL` = 6), затем `evidence/close.json` (`close`, причина и `abandoned`) с новыми хешами.

<!-- guide-step budget -->
```bash
node .ai/bin/protocol-decompose.cjs budget raise docs/ops/decompositions/<ID>.json --attempts 3 --rounds R_CHILD --total-attempts 4 --total-rounds R_TOTAL --approval evidence/raise.json --root .   # exit 1 DPF_BUDGET_AUTH
node .ai/bin/protocol-decompose.cjs budget raise docs/ops/decompositions/<ID>.json --attempts 3 --rounds R_CHILD --total-attempts 5 --total-rounds R_TOTAL --approval evidence/raise.json --root .   # exit 0 DECOMPOSE-OK budget revision=2
node .ai/bin/protocol-decompose.cjs close docs/ops/decompositions/<ID>.json --reason Stopped --disposition abandoned --approval evidence/close.json --root .   # exit 0 DECOMPOSE-OK close revision=3
node .ai/bin/protocol-decompose.cjs status docs/ops/decompositions/<ID>.json --base BASE --root .   # exit 0 state=closed
```
