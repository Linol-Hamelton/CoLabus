# CoLabus — ядро совместной работы ИИ-агентов в вашем проекте

Проект-хозяин (host project) — это проект, над которым вы работаете.
Ядро CoLabus — инструмент, а не предмет работы.
Разработка самого ядра ведётся в репозитории разработки, не здесь.

Версия ядра: 2.0.3-pre.11 (точная сборка — в `PRODUCT-VERSION.json`). Этот репозиторий — продукт: его собирает скрипт
из репозитория разработки по списку разрешённого, руками он не правится, история у каждой сборки чистая.

Первый запуск: [одна страница с шестью командами](docs/product/QUICKSTART.md). Запуск автора и читателя через ядро: [docs/product/LAUNCH.md](docs/product/LAUNCH.md).

### Известные ограничения выпуска 2.0.3-pre.11

Hardening этого предварительного выпуска, как и в 2.0.3-pre.7, ограничен записями отсечки: чтениями, поимёнными пробелами и кандидатами находок; полный hardening остаётся условием финального 2.0.3.

1. **Автоматическое назначение выключено.** Назначение всех ролей, включая читателей, работает только как совет в режиме `advise`; исполнителя выбирает человек. Установщик создаёт файл объявления режима `.ai/runtime/assignment-mode.json` основного checkout в режиме `advise` на 14 суток, если его нет (существующий файл не меняет, режим `assign` не пишет); отсутствующий или просроченный файл означает «выключено»; флаг `--assign auto` без объявления владельца запуск не меняет. Для включения нужны измеренные метрики каскада на реальных задачах по решению владельца от 2026-12-11; этот выпуск не заявляет достижения условий.
2. **Места запускаются только из полной установки.** Базовая установка (и прежняя установка без поля профиля) места не запускает: запуск отказывает `INSTALL_ROUTE_UNSUPPORTED` и называет pilot из исходного checkout по `docs/ops/PILOT-INSTALL.md` или продукт. Неполный рантайм pilot или продукта даёт `INSTALL_RUNTIME_INCOMPLETE` с маршрутом восстановления, неизвестный профиль — `INSTALL_PROFILE_INVALID`; откат к базе не делается. Запуск требует рабочего дерева Git с читаемым head, иначе `HEAD_UNREADABLE`. Реестр клиентов, изменённый между проверкой и стартом клиента, даёт отказ `CLIENT_REGISTRY_CHANGED`, клиент не стартует.
3. **Банк назначения по умолчанию свеж до 2026-12-23.** Продукт поставляет банк назначения по умолчанию; хост читает свой указатель банка и снимок, иначе банк по умолчанию. Срок — самая ранняя из дат банка и цен плюс 30 суток: за 5 суток печатается `WARN BANK_EXPIRES_SOON`, после 2026-12-23 банк даёт только совет, пока вы не примените новый пакет банка (`check`, затем `apply`). Перечень моделей и старое доказательство маршрута сами по себе не подтверждают его доступность сейчас.
4. **Клиентов нужно настроить на машине.** Полная установка и обновление создают отсутствующий пустой реестр `.ai/docs/clients.json` в основном checkout; существующий файл сохраняют, на staff-компьютере новый реестр не создают. Команда `node .ai/bin/protocol.cjs registry check --root HOST` проверяет существующий реестр без записи и печатает `CLIENT_REGISTRY_VALID`, где HOST — абсолютный корень хоста (основной checkout проекта на этой машине). При `CLIENT_REGISTRY_MISSING` выполните `node .ai/bin/protocol.cjs registry init --root HOST`: она создаёт только отсутствующий реестр и печатает `CLIENT_REGISTRY_CREATED`. Для любого существующего файла init отказывает `CLIENT_REGISTRY_EXISTS` и называет команду `registry check`. Затем настройте реальные клиенты по `LAUNCH.md`, раздел 2. Это файл владельца машины: его не коммитят, и он обслуживает все worktree проекта. Без него запуск отказывает `CLIENT_REGISTRY_MISSING` с командой восстановления; пустой реестр не разрешает запуск.
5. **Платформа и установка.** Порог установки продукта пока Node 22 или новее; набор ядра проверяется только на Node v24.20.0, Node 22 больше не проверенная среда. Проверен Windows; Linux и macOS не проверялись. Ранняя проверка пути сообщает длину корня, предел операции и совет перенести проект ближе к корню диска: для legacy fsutil новой установке доступно 226 символов, проверке файлов 188, обновлению с наиболее длинной резервной копией 161; доступный extended-path helper позволяет продолжить с предупреждением. Установка также заранее предупреждает о более строгом пределе будущего обновления; doctor сообщает о длине пути до остальных проверок: предупреждением, а сверх предела — строкой `[FAIL] PATH_LENGTH`. На томе, где путь проверяется пошагово (например, RAM-диск), корень проекта, к которому ведёт ссылка или junction, отказывает `EREALPATH_LINK`. Ярус `gpt-6.1-sol` в старой лестнице остаётся неизвестным; файлы выбора неизвестного происхождения остаются решением хозяина. Инструмент массового обновления проектов принимает опубликованную версию `X.Y.Z`, поэтому предварительный выпуск устанавливайте по инструкции ниже.
6. **Границы изоляции и сканирования.** Клиент, запущенный под той же учётной записью ОС, может подделать файлы и атаковать супервизор (принятая граница одной учётной записи); поэтому расход возвращается только по подписанной супервизором квитанции отказа, а отдельная учётная запись для клиентов в этот выпуск не входит. Проверка PowerShell читает установленные файлы ядра, а не файлы хоста, и не является границей безопасности. Сканер секретов не раскодирует произвольные base64 и процентное кодирование; значение внутри прозы следующей строки остаётся его границей. После маски и пробела слово из шести и более знаков может консервативно отказать. Тайм-аут маршрута MiniMax не завершает внучатый процесс клиента. Semgrep получают только автор и исправитель; codebase-memory на Kilo, OpenCode и MiMo закрыт до проверки фильтра исполнения, MCP на Kimi — до доказательства изоляции CLI.
7. **Граница записи требует настройки.** Если рабочий диск отличается от диска-примера X: в файле границы, обёртка печатает `WRITE-BOUNDARY skipped`; настройте поле `drive` по разделу о границе записи в руководстве оператора. Такая строка означает пропуск границы, а не успешную изоляцию.
8. **Сохранённые пределы инструментов.** Пробный запуск (dry run) не проверяет версию и модель клиента dispatch: эта проверка выполняется только при настоящем запуске. Декомпозиция с явно выбранным движком dispatch отказывает `SUPERVISOR_ENGINE_UNSUPPORTED`. Оборванная транзакция записи декомпозиции оставляет файл замка до явного восстановления; оборванная запись плана планировщика оставляет `<запись>.writer-lock`, следующий писатель получает `DPF_WRITE_CONFLICT`, замок снимается вручную, когда писателя точно нет. Подмена папки другим процессом и её возврат между соседними системными вызовами не закрыта. Без компилятора .NET Framework выводится `[reparse-query] fallback reason=no-compiler`. После гибели процесса короткий замок файла сигналов требует явного восстановления; смешанная работа старого и нового клиента не проверялась, частичная запись не повторяется. Если архивировать нечего, очистка деревьев после посадки не создаёт папку архива и не пишет строку удаления; scratch завершённых мест хранится 7 суток для done/counted и 14 для cut/failed/FAIL/BLOCKED, затем оператор запускает отдельную проверку с dry по умолчанию. Часть руководств по-прежнему называет непоставляемые пути.
9. **Проверки выпуска остаются за оператором.** Наличие кода ворот усиления не доказывает закрытие каждой находки; точная отсечка требует квитанций и подтверждённого списка. Полный прогон, сборку продукта и его ворота выполняет оператор. Проверка голого хоста без клиентов не покрывает реальные клиенты и их конфигурации, сервисную учётную запись и другие версии Node. Причины нестабильных тестов исправлены пакетами, но строки карантина закрываются только с доказательством. Метки журналов поставлены на первом шаге; второй шаг ещё впереди.
10. **Декомпозиция задачи с планировщиком только начинает работать.** Команды `propose`, `preview`, `approve`, `budget raise`, `close` и `children run` файла `.ai/bin/protocol-decompose.cjs` работают из обычного CLI, но первая реальная задача ещё не прошла: preview ещё не дал хеша для утверждения ни на одной реальной задаче. `migrate` отказывает `DPF_MIGRATION`, команды `recover` нет; `children start` без `--route CHILD=CLIENT:MODEL[:EFFORT]` отказывает `NO_ROUTE`; без действующего объявления режима хоста в `.ai/runtime/assignment-mode.json` (установка создаёт его на 14 суток) команды отказывают `DPF_ASSIGN_DISABLED`. Полный путь описан в `docs/ops/DECOMPOSE-PLANNER-GUIDE.md`; `--help` перечисляет все команды.
11. **Места на MiniMax Code CLI закрыты.** Клиент описан, но запуск места на нём отказывает `mcode-seat-isolation-unproved` или `mcode-author-isolation-unproved` (выход 3), пока посев входа в изолированное место не доказан; обхода нет.
12. **Предел плана снижен.** Валидатор отказывает CM-24 на `.ai/PLAN.md` длиннее 400 строк (было 1000) и на `.ai/TASK.md` длиннее 100; перед обновлением ядра сократите план.
14. **Локальные маршруты выключены.** Состояние каждого локального маршрута несёт `LOCAL_DISABLED`; сетевых вызовов нет. Места читателей Kimi K3.1 Pro требуют установленного CLIENT-MODELS этого выпуска; для GPT 6.2 нужен Codex CLI 0.177.1 или новее в PATH.

16. **Каскад доступен в пилотной установке.** PILOT-KIT-COMPLETE доставляет серверную часть каскада. Для запуска нужны настроенные клиенты и подтверждённые маршруты. Живая приёмка полного каскада впереди.

### Что изменилось в 2.0.3-pre.11

- Охрана тяжёлых прогонов повторяет чтение таблицы процессов при временном сбое и сохраняет отказ при недостоверной таблице.
- Независимые варианты проверки установщика и ссылок в продукте выполняются ограниченным числом дочерних процессов, каждый на своей копии.
- Три мутационных теста ворот пакета снова находят свои участки кода и проверяют прежние правила.
- Зелёный полный прогон фермы точного дерева может служить квитанцией проверки автора перед чтением.
- Охрана тяжёлых прогонов распознаёт собственные вспомогательные процессы, сохраняя проверку неизвестных строк.
- Проверки идентичности файлов сравнивают номера устройства и файла без потери точности.
- Реестр учитывает MiniMax M4, уточняет имя модели Kimi и объясняет проблемы окружения Kimi и MiMo.
- Установка и обновление доставляют данные назначения и службы планировщика и каскада. В установленном проекте доступны команды проверки фактов плана и маршрутов каскада.
- При временном сбое проверка генератора повторяется один раз, а отказ сообщает причину.
- Ферма закрепляет Node 24 для выполнения шардов и проверяет рантайм по квитанциям.
- Декомпозиция в режиме назначения применяет требования прямого запуска к каждой дочерней задаче; неподходящей роли остаётся совет с причиной.
- Одновременные запуски корректно ждут освобождения реестра заявок; настоящий конфликт получает именованный отказ.
- Посадка сообщает причины отказа и пути исправления; оператор может проверить посадочный индекс по истории первой линии.
- Повторная проверка допуска привязывает квитанцию к её содержимому и не переносит результат публикации на другое дерево.
- Сравнение каскада с базой GPT Sol считает приёмку, ложную приёмку, сильные вызовы, стоимость и время по записям. Живой результат предстоит измерить.
- Устаревшие задания фермы выделяются по голове и дереву, сохраняя запись причины и задания действующей головы.
- Авторы применяют проверочные рецепты по классам дефектов, а читатели указывают класс для каждой находки.
- Приём запуска сокращает повторное чтение журналов и учитывает неизвестного живого клиента в отдельном пуле с диагностикой.
- Отказ запуска до старта клиента оставляет терминальную запись с причиной; оператор видит, где запуск прекратился.
- Неразрешённые ссылки в записях дают предупреждение перед чтением. Документы поставки сохраняют строгий отказ.
- В реестре появился маршрут MiMo V2.6 Pro через Xiaomi Token Plan; допуск по роли и независимости сохраняется.
- При свободной очереди предварительная проверка и ферма могут идти параллельно; отказ проверки фиксируется и блокирует применение результата.
- Класс риска пакета определяется по изменённым путям и задаёт объём независимой проверки.
- Исправлены учёт имён секретов, идентичность Node для MCP, запись состояния диспетчера, служебные блокировки Git и вывод CLI валидатора.
- Одобренные решения можно донести при посадке по проверяемому префиксу журнала; расхождение блокирует этот путь.
- Входы выбора исполнителя собираются по единому контракту для совета и запуска. Режим хоста остаётся advise.
- Установленный проект сопоставляет объявленные владельцем модели с точными идентификаторами и псевдонимами банка.
- Механический конфликт платформенного отпечатка разрешается штатным генератором с повышением эпохи; остальные конфликты получают путь исправления.
- Повторяющиеся реализации в ядре сведены к общим инструментам с сохранением точек входа.
- Штатная очистка находит влитые и завершённые деревья и связывает применение с проверяемым планом.
- Проба и запуск используют общую конфигурацию модели. Для читателей Kimi увеличен предел полного пакета в рамках общего предела.
- Оценка сложности использует факты задачи и перечисляет неизвестные признаки и факторы.
- Очередь запуска автора удерживает одну работу на дерево, проверяет голову и отказывает повтору завершённого раунда без явной причины.
- Штатные сборщики обновляют сведения для банка моделей. Срок свежести поставленного банка по-прежнему определяется датами исходных данных.
- Хеш плана очистки устойчив к изменению времени ожидания; перед применением заново проверяются цели плана.
- Совет назначения использует уточнённые правила и данные маршрутов. Улучшение измерено повтором записанных запусков, живой замер пилота ещё впереди.
- Штатная проверка готовности посадки сводит факты о чтениях, ферме и прогнозе для кандидата.
- Превышение пределов текста предварительного чтения, отчёта читателя или элемента пакета сертификации даёт явный отказ.
- Исправления аудита продукта уточняют справку и отказы инструментов, а обслуживание посадочного индекса остаётся в исходном репозитории.

В `PRODUCT-VERSION.json` поле `builtAt` — дата коммита-источника (`sourceSha`, время committer в UTC),
а не время запуска сборщика и не показание часов пользователя. Сборка детерминирована:
один исходный коммит и один манифест дают одну дату; несовпадение с местными часами не означает ошибку.

Это **предварительный выпуск 2.0.3-pre.11** поверх выпуска 2.0.2: действующие записи L0–L9 по актам владельца, строгие ссылки и LCC,
запуск ассистентов через ядро, подбор исполнителей по данным и единый реестр работ; к ним добавлены разбиение крупной задачи на части,
пакет задачи из записей ядра, роль хоста при установке, карантин нестабильных тестов и исправления состояния маршрутов
(это вошло в 2.0.3-pre.1), конвейер назначения по бенчмаркам в режиме совета, тихая ферма с RAM-диском и охраной томов,
планировщик фермы, места MiniMax и MiMo, отказ запуска из папки рантайма и состав выпуска из посадочных коммитов
(это вошло в 2.0.3-pre.2), а также список из трёх–пяти исполнителей при неизвестной линии сертификатора, чтение модели и лимитов места
из записей клиента в окне запуска, размер пакета задачи по качеству под одним пределом безопасности, квитанция запуска сертификации,
единый рабочий узел фермы с тихим запуском и RAM-диском, проверки инъекций и происхождения решений в валидаторе,
полный `AGENTS.md` из блоков источника и сокращённый `CLAUDE.md` (это вошло в 2.0.3-pre.3), а также исправления для пилота декомпозиции
проекта-хозяина: охрана операций обновляется вместе с ядром, одно имя семейства на производителя из таблицы ядра, отсутствующее усилие
читается как неизвестный ярус, заголовок реестра кандидатов мигрирует при обновлении ядра (это вошло в 2.0.3-pre.4), а также
данные совета по моделям с формулой силы и банком бенчмарков, полный RAM-режим рабочего узла фермы и предел тяжёлых прогонов,
очистка кэшей и временных папок после посадки, ворота усиления и проверка автора перед сертификацией, реестр использования PowerShell
с потолком, исправления нестабильных тестов у причины, исправленный маршрут MiniMax, метки журналов вне текста пользователя,
более быстрая установка, единый сканер секретов и рабочая документация со схемами потоков, а также посадочная проверка записей фермы
(GATE-CIRCLES: пакет садится, только когда программа сама видит зелёный полный прогон фермы точной головы и дерева, зелёные ворота продукта и отсутствие ждущего пина читателя),
обновление снимка цен каталога выбора (PRICE-REFRESH), исправления нестабильных тестов у причины в файле сигналов, пине каталога и диагностике ворот продукта (FLAKE-CAUSES-6),
исправление очистки деревьев после посадки, которая теряла работу, лежавшую только в индексе (SWEEP-STAGED-FIX), и исправления чтения публикации (PUB5-FIXES; это вошло в 2.0.3-pre.5).
В 2.0.3-pre.6 и 2.0.3-pre.7 вошли реестр клиентов хоста, профиль установки и запуск на хосте, а в 2.0.3-pre.8 — назначение всех ролей в режиме совета, декомпозиция задачи планировщиком, проверка видов работы, одновременные запуски, список файлов ядра, ранняя проверка длины пути, срок хранения scratch и новые пределы размеров.
В 2.0.3-pre.10 вошла цепочка планирования и выбора. Пилот 2.0.3-pre.11 добавляет поставку служб каскада, исправления совета и выбор маршрутов проекта. Финальный 2.0.3 готовится для внутреннего использования. Внешний продукт — 2.0.4.

Исполнителя по-прежнему запускает человек, пока владелец не включит автоматическое назначение.

Посадка поезда и журнал запусков пишут файлы только через дескриптор, доказанный как файл на своём пути с настоящими папками; не закрыта лишь подмена папки другим процессом и её возврат между двумя соседними системными вызовами на каждой проверке пути, а для этого нужен контроль над планированием процесса.

## Что это

Несколько ИИ-ассистентов (Claude, Codex, Copilot, DeepSeek, GLM, Mistral, Qwen и другие) работают в одном
репозитории, не видя переписки друг друга. Единственный общий канал — файлы. Ядро задаёт, где что лежит и как
передаётся работа:

| Что | Где в проекте после установки |
| --- | --- |
| правила протокола для всех агентов | блок ядра в начале `AGENTS.md` |
| текущая задача и открытые вопросы | `.ai/TASK.md` |
| предлагаемый подход | `.ai/PLAN.md` |
| утверждённые решения (только дописываются) | `.ai/DECISIONS.md` |
| журнал каждой сессии | `.ai/worklog/` |
| рабочие слои ядра (процедуры, роли, схемы) | `.ai/core/` |
| инструменты: проверка, замок, передача, сессии | `.ai/bin/` |
| хуки Claude и Codex | `.claude/`, `.codex/` |

## Как установить в проект

Проект с husky: после установки валидатор даёт FAIL `GIT-HOOK-CONFIG` и печатает запись `ruleGates.hookManager`.
Владелец вносит её в `protocol-manifest.json` своим именем и датой; установщик эту запись не пишет.
Разрешение сохраняется при `--update`; оно действует только для указанного каталога известного менеджера в local/worktree.

Нужны Node.js 22 и git. Проект должен быть git-репозиторием без незакоммиченных изменений в отслеживаемых файлах. Стандартный
способ установки — клон опубликованного продуктового репозитория CoLabus на GitHub, ветка выпуска `release-2.0.3-pre.11`,
глубина 1; путь к папке на машине оператора в команде не нужен.

```powershell
git clone --depth 1 --branch release-2.0.3-pre.11 <адрес продуктового репозитория CoLabus> CoLabus
node CoLabus/docs/ops/kernel-install.cjs --target <путь к вашему проекту> --dry-run   # что будет сделано
node CoLabus/docs/ops/kernel-install.cjs --target <путь к вашему проекту>
```

Установщик ставит инструменты и слои ядра, создаёт недостающие файлы состояния `.ai/` (существующие не трогает),
дописывает свои строки в `.gitignore` и `.gitattributes` и вставляет блок ядра в начало `AGENTS.md` и `CLAUDE.md`
проекта. Ваш текст в этих файлах остаётся байт в байт после блока. Затем он запускает проверку и линт ядра в проекте
и печатает итог. Он ничего не коммитит и ничего не отправляет: посмотрите `git diff` и закоммитьте сами.

**Роль компьютера.** Компьютер сотрудника ставится одной командой с флагом `--host-role staff`; компьютер владельца —
`--host-role owner`:

```powershell
node CoLabus/docs/ops/kernel-install.cjs --target <путь к вашему проекту> --host-role staff
```

Установщик записывает `hostRole` в `protocol-manifest.json` проекта. На компьютере с ролью `staff` хуки сессии не пишут
журналы, замки и Evidence, а оператор получает опись доступа этого компьютера. Без флага уже записанная роль сохраняется
как есть, новая не придумывается. Неизвестное значение установщик отвергает до первой записи. Роль, которая уже
записана в проекте, флагом не меняется: вызов с другой ролью отвергается, пока в той же команде нет
`--confirm-host-role-change` (проект без записанной роли считается компьютером владельца). `--dry-run` печатает роль.
Флаги роли принимаются только с двумя дефисами и в нижнем регистре; форма `--host-role=staff` также допустима.
Манифест с BOM, неверным UTF-8 или повторяющимися ключами отвергается до записи; исправьте его явно перед установкой.
Те же правила действуют при вызове базового установщика с `--set-test-command`: подтверждённая смена роли и выбор
команды записываются вместе, а `--Verify` ничего не записывает.

**Окончания строк.** Протокол требует LF. Установщик сам записывает в `.gitattributes` блок
`BEGIN AI COLLABORATION PROTOCOL` с правилами `AGENTS.md text eol=lf` и `CLAUDE.md text eol=lf`, поэтому при включённом
`core.autocrlf=true` (по умолчанию в Git for Windows) вручную ничего добавлять не нужно. Проверка:
`git check-attr eol -- AGENTS.md CLAUDE.md` должна ответить `eol: lf` для обоих файлов. Закоммитьте `.gitattributes`
вместе с остальным результатом установки.

Набор пилота (слои L4–L6: обёртка запусков, сводка состояния, статистика запусков, мастер ключей) ставится вторым
шагом на отдельную ветку `kernel-pilot-*`:

```powershell
node CoLabus/docs/ops/pilot-install.cjs --target <путь к вашему проекту> --dry-run
node CoLabus/docs/ops/pilot-install.cjs --target <путь к вашему проекту> --keys=ask
```

Контракт этого установщика — `docs/ops/PILOT-INSTALL.md`; что делать после него — `docs/ops/PILOT-NEXT-STEPS.md`.

## Как работать

Каталоги `docs/ops/channels-catalog.json`, `docs/ops/mcp-catalog.json` и
`docs/ops/model-ladder.json` поставляются без проверенных записей проекта.
Перед настройкой подключений и рекомендаций заполните их собственными проверенными
данными. Пустой каталог не подтверждает наличие доступов или инструментов;
маршрут запуска модели задаётся явно. Схемы и проверки находятся в соответствующих
инструментах `docs/ops/`. Ядро и установщики не требуют заполненных каталогов.

Агенты читают `AGENTS.md` (Claude — через `CLAUDE.md`) и `.ai/TASK.md` в начале каждой сессии. Задачу ставит
владелец проекта. Как пользоваться слоями ядра и ежедневными командами — `docs/product/OPERATING.md`; руководство
оператора — `.ai/docs/PROTOCOL.md`; заметки по отдельным клиентам — `.ai/docs/`.

Проверка перед передачей работы, в корне вашего проекта:

```powershell
node .ai/bin/protocol-validate.cjs --root .
```

## Как обновить

```powershell
git clone --depth 1 --branch release-<новая версия> <адрес продуктового репозитория CoLabus> CoLabus-<новая версия>
node CoLabus-<новая версия>/docs/ops/kernel-install.cjs --target <путь к вашему проекту> --update
```

`--update` заменяет управляемые файлы ядра новыми (старые копии — в `.ai/backups/`), обновляет блок ядра в
`AGENTS.md` и `CLAUDE.md`. Состояние проекта обновление не меняет, кроме двух записей: файл режима назначения `.ai/runtime/assignment-mode.json`
создаётся в режиме `advise` на 14 суток, только если его нет; если реестр кандидатов
`.ai/runtime/CANDIDATES.md` несёт прежний заголовок каркаса pilot-install, заголовок заменяется на `# Operator candidates`
(остальные строки реестра остаются байт в байт). Отсутствующий реестр и реестр с верным заголовком не меняются; реестр, который не
проходит грамматику, останавливает обновление до первой записи, с причиной и исправлением. Журналы, `.ai/TASK.md`, `.ai/DECISIONS.md`,
`.ai/PLAN.md` и данные задач обновление не пишет (недостающие файлы состояния только создаются); `--dry-run` печатает план. Набор пилота обновляется командой
`node CoLabus/docs/ops/pilot-install.cjs --target <путь> --update` на ветке `kernel-pilot-*`.

**Обновление в отдельном git worktree.** Реестр кандидатов и файл режима назначения `.ai/runtime/assignment-mode.json`
принадлежат основному checkout проекта, а не worktree. Пробный и настоящий запуск печатают одну строку
`outside-target:` со всеми путями вне `--target`, которые они запишут (или `none`). С флагом `--stay-in-target` установщик
вне worktree ничего не пишет: строка называет пропущенные записи и команду для основного checkout после слияния —
`node CoLabus/docs/ops/kernel-install.cjs --target <основной checkout> --update`. Установка в основной checkout работает как
прежде. Задания планировщика Windows (state tick и silence alert) указывают на путь `--target`, а worktree после слияния
удаляют, поэтому в worktree установщик их не регистрирует, если нет флага `--schedules`, и печатает команду для основного
checkout после слияния: `node .ai/bin/operator/schedule.cjs install --root .`. Переменная `COLABUS_SCHEDULER=off` по-прежнему
отключает регистрацию везде.

**Набор пилота на ветке обновления.** `pilot-install.cjs --update` работает только на ветке с именем `kernel-pilot-*`
(отказ `R12`): правило защищает публичные ветки от набора. Ветку обновления ядра, которая должна обновить и набор пилота,
назовите `kernel-pilot-*` до запуска, например `git -C <путь> branch -m kernel-2.0.3 kernel-pilot-kernel-2.0.3`;
ветку `main` не переименовывайте, а создайте от неё ветку пилота: `git -C <путь> switch -c kernel-pilot-<имя>`. Отказ `R12`
печатает точную команду для текущей ветки.

**Окончания строк после обновления.** Если worktree создан при `core.autocrlf=true` до того, как обновление добавило
правило `eol=lf`, отслеживаемый файл может лежать с CRLF, хотя в индексе он с LF, и git считает его неизменённым. После
записи `.gitattributes` установщик сам заменяет такую рабочую копию содержимым индекса, только внутри `--target` и только
когда она отличается от индекса лишь CRLF, называет эти файлы строкой `line ends:` и обновляет запись индекса.

## Что внутри этого репозитория

- `.ai/core/` — слои ядра; `.ai/bin/` — инструменты; `.ai/docs/` — документация для операторов;
- `docs/ops/kernel-install.cjs`, `docs/ops/pilot-install.cjs`, `docs/ops/pilot-kit.json` — установщики и набор пилота;
- `docs/ops/fleet/fleet.cjs` — инструмент для нескольких проектов на одной машине (`docs/product/OPERATING.md`);
- `templates/` — нейтральные шаблоны файлов состояния, обзора и промпта;
- `docs/product/RULES-IN-FORCE.md` — расшифровка идентификаторов решений, на которые ссылаются файлы ядра;
- `tests/` — тесты инструментов, которые запускаются в этом дереве: `node .ai/bin/protocol-test.cjs --root .`.

## Лицензия

Все права защищены: продукт CoLabus закрыт, текст лицензии — в файле [`LICENSE`](LICENSE).

## Атрибуция (русский текст владельца)

**CoLabus** — продукт компании Labus.
Создан в 2026 году Русланом Фоменко (Ruslan Fomenko), инженером и учёным, для развития технологий генеративных моделей и повышения качества и проверяемости их работы. Руководитель рекламной кампании Labus.
Контакты: Telegram [@Fomenko_Ruslan](https://t.me/Fomenko_Ruslan) · e-mail fruslanj@gmail.com · Instagram @profit.generator
Первоисточник идеи и технологии: Colabs.

## Attribution (English line)

**CoLabus** is a product of the company Labus. Created in 2026 by Ruslan Fomenko, an engineer and scientist, to advance generative-model technologies and make their work better and verifiable. Head of the Labus advertising campaign. Contacts: Telegram @Fomenko_Ruslan (https://t.me/Fomenko_Ruslan), e-mail fruslanj@gmail.com, Instagram @profit.generator. Original idea and technology: Colabs.

<!-- product-command-catalog:start -->
## Команды оператора

Каждая строка задаёт путь команды в продукте и её назначение. Запуск: `node <путь> --help`.
Полный каталог строится из поставляемых CLI и первых строк комментариев; английские заголовки приведены как данные исходников.

| Команда | Назначение |
|---|---|
| `.ai/bin/access.cjs` | One read-only inventory. The only writes are one per-machine JSON record in this checkout's ignored runtime. |
| `.ai/bin/access/inventory.cjs` | Legacy routes repeat client model lists. Typed inventory/cache needs a larger |
| `.ai/bin/access/provider.cjs` | Private child of channels-env. Values exist only in this process's request headers and memory. |
| `.ai/bin/accounting/launch-journal-sync.cjs` | План переноса pending-записей в постоянный журнал |
| `.ai/bin/accounting/launch-record-validate.cjs` | launch-record-validate.cjs - checks and merges launch records |
| `.ai/bin/accounting/launch-stats.cjs` | Сводка запусков по журналу и pending-буферу |
| `.ai/bin/accounting/pairs-build.cjs` | pairs-build.cjs - the builder of the pairs recorder |
| `.ai/bin/accounting/pairs-report.cjs` | Сравнение записанных пар запусков |
| `.ai/bin/accounting/run-usage-summary.cjs` | Read-only meter over terminal records. One terminal record per seat launch. |
| `.ai/bin/lib/accept-run-child.cjs` | Trusted observer. Runs under Node permissions, without child/worker/addon/FFI grants. |
| `.ai/bin/lib/accept-run.cjs` | Replay a card against two immutable Git snapshots; never execute the working tree. |
| `.ai/bin/lib/semgrep-seat-server.cjs` | Restricted stdio endpoint. No prompts, resources, server-initiated requests, or arbitrary method forwarding. |
| `.ai/bin/mcp-wiring.cjs` | mcp-wiring: the kernel owns the two mandatory MCP servers qmd and codebase-memory |
| `.ai/bin/metrics/M-001.cjs` | M-001: LCC defects caught by the author against those found by the reviewer, by layer |
| `.ai/bin/metrics/M-002.cjs` | M-002: owner clarifications per stop-question |
| `.ai/bin/metrics/M-003.cjs` | M-003: certification rounds per package; empty rounds |
| `.ai/bin/metrics/M-004.cjs` | M-004: escape defects — defects found AFTER a PASS |
| `.ai/bin/metrics/M-005.cjs` | M-005: certifier verdict against the final outcome |
| `.ai/bin/metrics/M-006.cjs` | M-006: share of instruction context against work |
| `.ai/bin/metrics/M-007.cjs` | M-007: full cost of a closed task — tokens, wall time, model, effort |
| `.ai/bin/metrics/M-008.cjs` | M-008: signals per package by type; time until a group closes |
| `.ai/bin/metrics/M-009.cjs` | M-009: spread of repeated comparative runs of one variant against the difference |
| `.ai/bin/metrics/M-010.cjs` | M-010: frames with a recorded verdict against open frames, by stream; DIG/DIG_FLOOR/ |
| `.ai/bin/metrics/M-011.cjs` | M-011: leakage at closure — artifacts of closed frames found by the detector after |
| `.ai/bin/operator/auto-retire.cjs` | Worktree retirement, Class A. Offline landed proof; dry-run is read-only. |
| `.ai/bin/operator/layer.cjs` | Operator layer of a project: what the operator must see without |
| `.ai/bin/operator/processes.cjs` | Process report and guarded stop of the operator layer. |
| `.ai/bin/operator/schedule.cjs` | Schedules of the operator layer: the state tick every tickMinutes |
| `.ai/bin/ops-tools/author-check.cjs` | Author check: affected tests, the short common set and triggered heavy tests in ONE driver |
| `.ai/bin/ops-tools/author-gate.cjs` | One author-facing line. A derived count alone does not determine refusal; |
| `.ai/bin/ops-tools/author-launch.cjs` | Подготовка и запуск авторского места |
| `.ai/bin/ops-tools/author-quick.cjs` | Быстрая проверка фактов перед передачей читателям |
| `.ai/bin/ops-tools/author-select.cjs` | Author test selection. Depth 1: an enrolled test whose text names a changed file. Depth 2: |
| `.ai/bin/ops-tools/cand-add.cjs` | Add one building row for a new stream to the live candidate registry. The row is appended |
| `.ai/bin/ops-tools/cert-count.cjs` | Read-only qualification of ONE report against ONE completed launch-record/1. |
| `.ai/bin/ops-tools/cert-queue.cjs` | A single-attempt queue contract, not a scheduler. All writers share this lock. |
| `.ai/bin/ops-tools/cert-verdict.cjs` | Локальная проверка вердикта отчёта |
| `.ai/bin/ops-tools/discipline.cjs` | Проверка операторских ограничений |
| `.ai/bin/ops-tools/flake-quarantine.cjs` | The command of the flaky-test quarantine register |
| `.ai/bin/ops-tools/heavy-gate.cjs` | Heavy-run gate |
| `.ai/bin/ops-tools/landing-cleanup.cjs` | План очистки после посадки с предварительным архивированием |
| `.ai/bin/ops-tools/landing-facts.cjs` | landing-facts.cjs |
| `.ai/bin/ops-tools/language-check.cjs` | A heuristic, WARN-only scan of the language contract. The |
| `.ai/bin/ops-tools/launch-preflight.cjs` | Launch preflight: facts a launch is checked against before it spends a seat. A refusal names its fact; a fact that is only |
| `.ai/bin/ops-tools/legacy-stub.cjs` | Forwarding stubs for the old entry points. The operator tools used to live only outside |
| `.ai/bin/ops-tools/lib/receipt-text.cjs` | The one sentence about an author-check receipt is built from the receipt JSON and nothing else |
| `.ai/bin/ops-tools/loops.cjs` | Управление операторскими циклами |
| `.ai/bin/ops-tools/machine-sheet.cjs` | Routine package checks, advisory only. Precertification is delegated to the LINE, |
| `.ai/bin/ops-tools/merge-line.cjs` | Default: guarded clean merge. Source-only resolve mode delegates closed policies. |
| `.ai/bin/ops-tools/packet-measure.cjs` | packet-measure: the measure of the packet context. Advisory only: it decides nothing, writes nothing and starts no client. |
| `.ai/bin/ops-tools/post-landing-sweep.cjs` | The cleanup after landing: the worktrees of packages that landed and of seats that ended are removed after the work in them is archived. |
| `.ai/bin/ops-tools/post-landing.cjs` | Проверка состояния после посадки и дальнейших действий |
| `.ai/bin/ops-tools/precert-check.cjs` | Проверка готовности кандидата к чтению |
| `.ai/bin/ops-tools/product-gate-early.cjs` | Optional source publication checker. Installed kernels have no source build |
| `.ai/bin/ops-tools/proxy-health.cjs` | Endpoint availability only. No credentials, redirects, inference or client configuration. |
| `.ai/bin/ops-tools/proxy-seats.cjs` | Replay is a new author attempt, never a client session resume. Reservations cover |
| `.ai/bin/ops-tools/pulse.cjs` | Краткий снимок состояния мест и проверок |
| `.ai/bin/ops-tools/register-launch.cjs` | Source-only operator CLI. Acknowledging --operator declares the caller's |
| `.ai/bin/ops-tools/release-composition.cjs` | Release composition from git |
| `.ai/bin/ops-tools/seat-count.cjs` | Число живых мест и свободная ёмкость выбранного проекта |
| `.ai/bin/ops-tools/seat-queue-worker.cjs` | Private worker of seat-queue: fixed kernel launch functions, never an arbitrary command. |
| `.ai/bin/ops-tools/seat-queue.cjs` | run is a bounded, restartable queue loop; status/resume are read only; release frees |
| `.ai/bin/ops-tools/seat-verify.cjs` | Verify that a launched seat really runs. For each name: wait until its running marker is |
| `.ai/bin/ops-tools/seat-watch.cjs` | События завершения мест и заданий фермы, каждое один раз |
| `.ai/bin/ops-tools/train-land.cjs` | Подготовка и проверка посадки поезда |
| `.ai/bin/ops-tools/landing-ready.cjs` | Проверка готовности ветки к посадке по результатам фермы и независимых читателей |
| `.ai/bin/ops-tools/lib/index-shadow.cjs` | Проверка журнала наблюдений индекса потребителей и план восстановления его привязок к посадкам |
| `.ai/bin/ops-tools/wait-slot.cjs` | wait-slot: block until fewer than the total cap of the policy run and the named client is |
| `.ai/bin/ops-tools/wt-inventory.cjs` | Опись рабочих деревьев и локальных веток |
| `.ai/bin/protocol-archive.cjs` | Moves older entries from a session journal into .ai/ARCHIVE.md, |
| `.ai/bin/protocol-bg.cjs` | Detached commands are diagnostics only. Evidence remains owned by protocol-handoff. |
| `.ai/bin/protocol-cascade.cjs` | Installed entry point of the cascade. The product installs the cascade backend |
| `.ai/bin/protocol-context.cjs` | protocol-context.cjs - the context resolver of the packet compiler. It derives the architecture context of one task |
| `.ai/bin/protocol-core.cjs` | protocol-core.cjs - lint, catalog, check-links, packet, lcc, verify and root-size for kernel |
| `.ai/bin/protocol-decompose.cjs` | Проверка декомпозиции и подготовка заданий |
| `.ai/bin/protocol-delegation.cjs` | protocol-delegation.cjs - deterministic checker of delegation records |
| `.ai/bin/protocol-dispatch.cjs` | protocol-dispatch.cjs |
| `.ai/bin/protocol-failover.cjs` | Failover event recorder and resolver recommendation |
| `.ai/bin/protocol-gates.cjs` | protocol-gates.cjs - the rule gates by hand, and their audit counters |
| `.ai/bin/protocol-handoff.cjs` | Attaches verifiable evidence to a session journal entry. |
| `.ai/bin/protocol-hooks.cjs` | Shared SessionStart/Stop logic. Product entrypoints supply their namespace. |
| `.ai/bin/protocol-index.cjs` | Derives a compact, addressable index of .ai/DECISIONS.md. |
| `.ai/bin/protocol-journal.cjs` | S5-T05: append only through a new newest entry, never edit prior Evidence. |
| `.ai/bin/protocol-ledger.cjs` | Coverage ledger and duplicate detection for work done over a corpus. |
| `.ai/bin/protocol-lock.cjs` | Cooperative ownership of TASK, PLAN, DECISIONS and ARCHIVE in one checkout. |
| `.ai/bin/protocol-packet.cjs` | protocol-packet.cjs - the packet compiler |
| `.ai/bin/protocol-plan.cjs` | protocol-plan.cjs |
| `.ai/bin/protocol-prose.cjs` | protocol-prose.cjs - the mechanical part of layer L7 |
| `.ai/bin/protocol-retrieval.cjs` | Rules retrieval: the retriever of the seat packet. |
| `.ai/bin/protocol-runrecord.cjs` | ============================================================================ |
| `.ai/bin/protocol-scope.cjs` | Проверка границ разрешённых изменений кандидата |
| `.ai/bin/protocol-session.cjs` | Session entry point for assistants without hooks. |
| `.ai/bin/protocol-setup.cjs` | AI Collaboration Protocol installer, protocol v2.0.3-pre.11. |
| `.ai/bin/protocol-signals.cjs` | ============================================================================ |
| `.ai/bin/protocol-test.cjs` | Node test driver for the protocol regression suite |
| `.ai/bin/protocol-validate.cjs` | P3 Node validator entry and CLI |
| `.ai/bin/protocol-verdict.cjs` | protocol-verdict.cjs - Verdict arithmetic and root-cause stop checks. |
| `.ai/bin/protocol.cjs` | Unified Operator CLI for AI Collaboration Protocol. |
| `.ai/core/L3-tools/kilo-routes.cjs` | Инвентаризация доступных маршрутов моделей Kilo |
| `.claude/hooks/protocol-hooks.cjs` | Keep the Claude entrypoint and exports compatible with existing installs. |
| `.codex/hooks/protocol.cjs` | Contract: https://learn.chatgpt.com/docs/hooks |
| `docs/ops/cert-launch.cjs` | Tracked copy of the generic targeted certifier launcher used via launch-wrapper. |
| `docs/ops/cert-task.cjs` | Data-driven certification tasks; legacy cert-launch callers remain unchanged. |
| `docs/ops/certifier-rating.cjs` | certifier-rating.cjs - reproducible certifier rating from recorded verdicts of past |
| `docs/ops/certifier-select.cjs` | certifier-select.cjs - deterministic recommendation of certifier seats for a candidate |
| `docs/ops/channels-approve.cjs` | channels-approve: the auto-approval setting of every client, owned by the kernel |
| `docs/ops/channels-dedupe.cjs` | channels-dedupe: find duplicate and misplaced keys in a project. REPORT ONLY: it deletes, edits and moves nothing, and every |
| `docs/ops/channels-doctor.cjs` | channels-doctor: ONE checklist of what the user must do to connect the channels |
| `docs/ops/channels-env.cjs` | channels-env: run ONE command with the needed keys loaded from the OS credential store into the CHILD environment only |
| `docs/ops/channels-guard.cjs` | channels-guard: refuse to commit files named like key stores, and files whose content has the shape of a secret |
| `docs/ops/channels-keys.cjs` | channels-keys: add, rotate, list and remove channel keys in the OS credential store |
| `docs/ops/channels-verify.cjs` | channels-verify: for every key-bearing service whose key is available on this machine, ONE read-only authenticated request to a documented endpoint, |
| `docs/ops/channels-wizard.cjs` | Пошаговое добавление ключей сервисов выбранного проекта |
| `docs/ops/fix-launch.cjs` | Tracked copy of the generic Claude fixer launcher used via launch-wrapper. |
| `docs/ops/fleet/fleet.cjs` | fleet: the fleet of projects that carry the kernel |
| `docs/ops/injection-scan.cjs` | injection-scan.cjs - model-free prompt-injection scanner |
| `docs/ops/kernel-install.cjs` | kernel-install: install |
| `docs/ops/l3-select.cjs` | Stage 1: seven strict documents plus explicit time. Pure plan, no launch or write. |
| `docs/ops/ladder-build.cjs` | ladder-build: builds docs/ops/model-ladder.json |
| `docs/ops/launch-packet.cjs` | Compile and place one kernel instruction inside the worktree that will be launched. |
| `docs/ops/launch-wrapper.cjs` | launch-wrapper: the one way to start a certifier, fixer or any agent session |
| `docs/ops/mcp-recommender.cjs` | Project reader for the MCP recommender skill |
| `docs/ops/mcp-schema-budget.cjs` | Measures the tool-schema size of MCP servers |
| `docs/ops/metrics/M-001.cjs` | Compatibility forwarding; implementation belongs to the installed kernel. |
| `docs/ops/metrics/M-002.cjs` | Compatibility forwarding; implementation belongs to the installed kernel. |
| `docs/ops/metrics/M-003.cjs` | Compatibility forwarding; implementation belongs to the installed kernel. |
| `docs/ops/metrics/M-004.cjs` | Compatibility forwarding; implementation belongs to the installed kernel. |
| `docs/ops/metrics/M-005.cjs` | Compatibility forwarding; implementation belongs to the installed kernel. |
| `docs/ops/metrics/M-006.cjs` | Compatibility forwarding; implementation belongs to the installed kernel. |
| `docs/ops/metrics/M-007.cjs` | Compatibility forwarding; implementation belongs to the installed kernel. |
| `docs/ops/metrics/M-008.cjs` | Compatibility forwarding; implementation belongs to the installed kernel. |
| `docs/ops/metrics/M-009.cjs` | Compatibility forwarding; implementation belongs to the installed kernel. |
| `docs/ops/metrics/M-010.cjs` | Compatibility forwarding; implementation belongs to the installed kernel. |
| `docs/ops/metrics/M-011.cjs` | Compatibility forwarding; implementation belongs to the installed kernel. |
| `docs/ops/ops-guard.cjs` | ops-guard: candidate registry, claims and the pre-launch gate |
| `docs/ops/pilot-install.cjs` | pilot-install: put the current kernel |
| `docs/ops/pilot-kit/run-and-record.cjs` | run-and-record: run one command and append one launch-record/1 line to docs/ops/LAUNCHES-PILOT.jsonl of this repository. |
| `docs/ops/pin-separators-build.cjs` | Offline derivation: node docs/ops/pin-separators-build.cjs <confusables.txt> |
| `docs/ops/quota-measure.cjs` | S5 read-only day totals. No repricing old launches with today's prices; unknown is not zero. |
| `docs/ops/resolver-shadow.cjs` | resolver-shadow: the recording mode |
| `docs/ops/risk-class.cjs` | risk-class.cjs - two-stage risk classification PRE_CLASS / POST_CLASS by blocking power |
| `docs/ops/scratch-retention.cjs` | Finished-seat scratch only. Dry by default; no scheduler is installed. |
| `docs/ops/seat-check.cjs` | seat-check.cjs - operator acceptance of a certifier seat by its served model |
| `docs/ops/state-brief.cjs` | state-brief: one compact, read-only status page for the owner and the operator session. It replaces 5-8 separate checks. |
| `docs/ops/temp-retention.cjs` | temp-retention: the safety net of the temp-hygiene layers |
| `docs/product/launch-records/tools/launch-fill.cjs` | launch-fill.cjs - fill |
| `docs/product/launch-records/tools/launch-record-backfill.cjs` | launch-record-backfill.cjs - rebuilds launch-record/1 lines for past launches from the launchers and call files in |
| `docs/product/launch-records/tools/launch-record-validate.cjs` | Compatibility forwarding; implementation belongs to the installed kernel. |
| `docs/product/launch-records/tools/launch-stats.cjs` | Сводка запусков по журналу и pending-буферу |
| `tools/analysis/selection-intake-report.cjs` | Recommendation vs actual invocation vs observed outcome. Read-only, never a gate. |
| `tools/assign/assign-all-outcome.cjs` | The outcome of every automatic launch and its reading by the assignment. One intent has one named phase at any |
| `tools/assign/assign-all.cjs` | The decision of one automatic assignment of any role: the checks run in one fixed order and the first failed |
| `tools/assign/assign-control.cjs` | Operator and owner commands of the assign mode. |
| `tools/assign/assign-result.cjs` | The result counter of the automatic assignment: N_AA, the number of accepted results of automatically assigned and |
| `tools/assign/assign.cjs` | Policy-based assignment of a task to available routes. |
| `tools/assign/bank-snapshot.cjs` | The runtime reader of the assignment bank: one reader for the kernel and for an installed project. It reads the |
| `tools/assign/bank-update.cjs` | The data update of a host: the host owner checks a local bank bundle against the hash taken from the publication, |
| `tools/assign/feedback.cjs` | Classifier fields, reasons and the execution lock hash are optional: a |
| `tools/assign/local-endpoints.cjs` | The host declaration of the local model endpoints |
| `tools/assign/reader-outcomes.cjs` | Finished, independent readings are a separate source, never benchmark rows. |
| `tools/assign/round-kind.cjs` | The kind of a round as a declared, checked fact of a launch |
| `tools/assign/route-lists.cjs` | The route catalog of the host from its two route lists |
| `tools/assign/route-order.cjs` | Route order: the order of routes by money, as DATA plus a hard check. |
| `tools/assign/route-proof-report.cjs` | Read-only inventory of the registered working pool and its advisory route proofs. |
| `tools/assign/task-descriptor.cjs` | Prepare once, consume at every launch through launch-intake. Offline only. |
| `tools/cycle/controller.cjs` | Подсказка следующего шага пакета; активные действия требуют явных флагов |
| `tools/cycle/ledger.cjs` | The read-only measurement ledger of the cycle controller |
| `tools/cycle/lifecycle.cjs` | C8: a pure projection. The read adapter and explicitly enabled effects are separate. |
| `tools/exec/run.cjs` | run.cjs |
| `tools/gates/check-plan.cjs` | check-plan.cjs - which risk class and which checks does a change need? |
| `tools/gates/reserved-names.cjs` | reserved-names.cjs - read-only checker of repository paths that Windows cannot hold or holds as a |
| `tools/gates/verdict-check.cjs` | verdict-check.cjs - does a report's verdict agree with its own findings table? |
| `tools/gates/write-set-check.cjs` | write-set-check.cjs - may these tasks run at the same time? |
| `tools/operator-knowledge/declarations.cjs` | Read-only owner work queue. Commands reference unset owner inputs; no facts are invented. |
| `tools/operator-knowledge/declare.cjs` | declare.cjs - the ONLY writer of DECLARED route fields |
| `tools/operator-knowledge/handover.cjs` | Подготовка передачи операторской смены |
| `tools/operator-knowledge/health.cjs` | Pulse interface: no declared values or raw launch output enter this report. The one derived exception is the reset time of a quota |
| `tools/operator-knowledge/owner-rules.cjs` | owner-rules.cjs - the owner rules as a kernel record |
| `tools/operator-knowledge/refresh-tick.cjs` | One tick for the admitted LOOP-SUPERVISOR runner. No timer or scheduler here. |
| `tools/operator-knowledge/refresh.cjs` | refresh.cjs - the ONLY writer of MEASURED route fields |
| `tools/operator-knowledge/summary.cjs` | summary.cjs - the bounded ROUTE-STATE summary of the SessionStart injection |
| `tools/operator/auto-retire.cjs` | Compatibility forwarding; implementation belongs to the installed kernel. |
| `tools/operator/operator.cjs` | Operator workflow: seats, pairs, verdicts, landings and task contracts. |
| `tools/operator/prereview.cjs` | Advisory free-model pre-review |
| `tools/operator/routes.cjs` | Seat routes are the L4 card roster. Credentials stay in the child environment. |
| `tools/operator/run-client.cjs` | Private child of launch-wrapper. Raw client output is never forwarded or persisted. |
| `tools/outcomes/cli.cjs` | Record, export, verify and ingest outcome bundles. |
| `tools/route/drive.cjs` | The coordinator owns one shared ledger. Never reclaim an unfinished dispatch. |
| `tools/route/outcome-bank.cjs` | Projections only. The native append-only attempt ledger owns all persisted data. |
| `tools/route/routes-table.cjs` | Render only recorded observations; an unlabelled success is never pRight. |

<!-- product-command-catalog:end -->
