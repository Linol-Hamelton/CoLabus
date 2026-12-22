# Calling another agent from the terminal

Several assistants work in these repositories and they do not share chat history.
Most of them can be started directly from a terminal. This file is the contract for
that: who can be called, how, and what a call does and does not transfer.

It is a managed protocol document. The installer copies it into every project, so
the same rules hold in the protocol source repository and in every host project.

Read `AGENTS.md` first. Nothing here weakens it.

---

## 1. The roster

The host client registry `.ai/docs/clients.json` supplies `binary`, `command`, `present`, `model.how` and `effort.how`, together with the verification date. Read the installed registry before dispatch; the table below shows command forms supported by the source registry and does not establish host availability. Full arguments and route choices come from the host data (section 9).

| Client id | Binary | Форма неинтерактивного запуска из command |
| --- | --- | --- |
| claude | `claude` | `-p {message}` |
| codex | `codex` | `exec … {message}` |
| copilot | `copilot` | `-p {message}` |
| vibe | `vibe` | `-p {message}` |
| kilo | `kilo` | `run … {message}` |
| kimi | `kimi` | `-p {message}` |
| mimo | `mimo` | `run {message}` |
| cline | `cline` | `… {message}` |
| goose | `goose` | `run -t {message}` |
| opencode | `opencode` | `run … {message}` |
| qwen | `qwen` | `-p {message}` |
| webbee | `webbee` | `command: []`: шаблон запуска не объявлен |
| mcode | `mcode` | `exec … --input -`; места на этом клиенте пока отказывают (поле `auth` записи) |

Сейчас в реестре исходного репозитория ядра 13 записей: после `webbee` добавлен клиент `mcode`. В установленном проекте реестр принадлежит владельцу машины и лежит в корне хоста: его создаёт пустым команда `node .ai/bin/protocol.cjs registry init --root HOST`, клиентов в него вписывает владелец, а запуск без реестра отказывает `CLIENT_REGISTRY_MISSING`; таблица там — образец формы запуска, а не содержимое реестра. Наличие записи не доказывает доступность маршрута, квоту или поддержку данного клиента каждым wrapper. Неизвестные шаблоны не выдумывают. Воспроизводимый список:
`node -e "const d=require('./.ai/docs/clients.json'); for(const [id,c] of Object.entries(d.clients)) console.log(id,c.binary,JSON.stringify(c.command))"`.

DeepSeek запускается через клиент `kilo`; его модели перечислены в записи kilo,
доступность маршрута проверяют по данным хоста. Для сертификации нужны собственная
сессия, доступ к репозиторию и receipt; чат-транскрипция остаётся advisory по
AGENTS §5.5. Ограничения отдельного клиента нельзя переносить на семейство модели.

---

## 2. A call is a dispatch, never a transfer of authority

Calling another agent hands over a task. It hands over nothing else.

- The called agent is bound by the same `AGENTS.md` and the same `.ai/DECISIONS.md`.
- A caller cannot grant an approval it does not have. An owner approval comes from the
  owner, and a proposal stays a proposal until then.
- A caller cannot authorise a callee to skip the completion gate, to mark
  `Status: Completed`, or to write a `PASS` it has not earned.
- A caller cannot widen the freeze, the forbidden paths or the scope of a task by
  writing a wider scope into the prompt.

If a prompt asks for something the protocol forbids, the called agent refuses that
part, does the rest, and records the refusal in its own journal.

---

## 3. The called agent owns its own session

Before doing any work, the called agent starts its own protocol session in the target
repository:

```bash
node .ai/bin/protocol-session.cjs start --agent <name>
```

That prints its context, its session id and one owner name. The callee uses that owner
name for its journal, its lock and its evidence.

- One journal per session. Nobody writes into another session's journal, and a caller
  never records a receipt for a callee.
- The caller does not hold the shared-document lock while a callee needs it. One writer
  at a time, whoever that writer is.
- If the callee changes the tree, it writes its own entry with all five labels and runs
  `protocol-handoff.cjs record --owner <its own owner name>`.

A call that runs in print mode inside another agent's terminal still produces a real
tree change when it edits files. Print mode is not a reason to skip the journal.

---

## 4. Terminal output is not evidence

What a callee prints into the caller's terminal is a claim. It is exactly as good as
prose in a journal, and it is not an Evidence block.

- Evidence is the callee's own journal entry plus its own `record` receipt.
- A result that exists only as stdout or in a chat panel is advisory. Persist it, if it
  matters, through the section 5.5 transcription fallback, with the header that
  fallback requires, and mark it non-certifying.
- Never paste a callee's claimed test result into your own entry as if you ran it. Name
  who ran it and link their receipt, or run it yourself.

---

## 5. Calling someone does not make you independent of them

Independence is a property of the work, not of the process boundary.

An agent that invokes another agent and writes its prompt has shaped and controlled
that work. By PROTO-DEC-0041 item 1 it may not then issue a `CERTIFYING` verdict on the
result. The certifier of a high-risk candidate stands outside both execution and
control, and a high-risk candidate needs two such reviewers working in parallel on the
same input package.

This is the rule most easily lost when dispatching becomes cheap. A caller can produce
five opinions in five minutes; none of them is an independent review of the caller's
own task.

---

## 6. Safe invocation

Default to the least privilege that still lets the task finish.

- Prefer a read-only or sandboxed run for anything that only needs to look:
  `codex exec -s read-only`, `vibe --enabled-tools <list>`.
- Do not pass `--dangerously-skip-permissions`, `--dangerously-bypass-approvals-and-sandbox`,
  `--allow-all-tools`, `--auto-approve` or `--yolo` unless the owner authorised that run.
  Record it in your entry when you do.
- Scope the workspace explicitly: `--add-dir`, `-C/--cd`, `--workdir`. A callee should
  not discover a second repository by accident.
- Bound the run where the CLI supports it: `vibe --max-turns --max-price --max-tokens`,
  `codex exec --ephemeral`.
- MCP-план запуска определяет `.ai/bin/lib/seat-mcp.cjs`, а не таблица клиентов.
  `cert-launch.cjs` содержит ветви claude, codex, vibe, kilo, mimo, kimi, cline,
  opencode и qwen (специальные адаптеры имеют дополнительные условия).
  Автор/fixer/pre-review получает только доказанные для клиента серверы ядра;
  blind certifier — ни одного, chained certifier — набор ядра по его контракту.
  Для claude/codex/vibe применяются ограничения инструментов, включая read-only
  codebase-memory; неизвестная поддержка не объявляется работающей.
  Опциональный Semgrep выбирается из конфигурации ядра только для разрешённой роли.
  Читайте строку `SEAT_MCP` конкретного запуска. `COLABUS_SEAT_MCP=1` — явный
  выбор пользовательской конфигурации там, где политика его допускает.
  Codex `--ignore-user-config` также исключает пользовательские trust/hooks;
  запуск в основном checkout сообщает WARN. Нельзя считать hooks включёнными
  только по наличию файлов проекта.
- `node .ai/bin/mcp-wiring.cjs doctor` reports per client whether qmd and codebase-memory are registered and
  reachable; `apply` adds the missing entries (a dry run unless `--apply`; backup first). The MCP call metric is
  not available in this release: `metric` prints one line that says so, reads nothing, prints no count and exits 0.
  All of it is advisory, never Evidence.
- Never put a key, token or password into a prompt or a command line. Keys live in
  environment variables; the handoff scanner blocks entries that carry them.
- Run the callee in the repository the task belongs to. A protocol session in one
  checkout does not commit in another.

---

## 7. What a dispatch prompt must carry

A dispatch that omits these produces a round of clarification instead of work:

1. The repository and the exact start command for the callee's own session.
2. The task, and what is explicitly out of scope.
3. Forbidden paths, and the baseline commit SHA the work starts from.
4. What counts as done, stated so it can be checked by running something.
5. Who reviews, and the reminder that the callee may not mark its own work Completed.
6. The closing steps: `git diff`, a five-label journal entry, then `record`, and report
   the exit codes it actually printed.

Для автора и сертификатора исходного ядра задание называет точный базовый commit.
Тяжёлые прогоны — операторские: полный набор, затронутый набор (`--affected`) и
широкий выбор стартует только окружение с операторским грантом
`PROTOCOL_OPERATOR_HEAVY=1` (его выставляют поезд посадки, авторская проверка
оператора и окружение фермы); без гранта водитель печатает одну строку отказа
(`heavy runs are the operator's: ...`) и выходит с отдельным кодом 3, до любых
проверок. Месту доступны только узкие наборы: пустое значение `--file`/`--only` —
ошибка использования, а выбор (`--file`/`--only`/`--rerun-failed`), совпадающий
более чем с 12 тестовыми файлами, считается тяжёлым и требует тот же грант;
например `node .ai/bin/protocol-test.cjs --root . --file tests/<file>.test.cjs`.
Тяжёлые файлы проекта (сборка продукта и его установка) без гранта сообщают
пропуск теста с той же причиной, а не молчаливый успех.
Селектор печатает причины отбора. Неизвестное влияние требует FULL fallback;
при `PROTOCOL_NO_FULL_SUITE=1` он блокируется и передаётся оператору посадки.
Сужать такой набор до произвольной проходящей части нельзя.
Полный набор выполняется в поезде посадки. Семантика переменной для handoff record
сохранена; затронутые прогоны остаются диагностическими.
Установленные проекты используют собственный механизм отбора и проверки продукта;
правило гранта действует и там: их водитель несёт ту же проверку.

---

## 8. Propagation

Перед передачей автор может запустить лёгкую проверку
`node .ai/bin/ops-tools/author-quick.cjs . origin/v2.0.0`.
Она читает тот же модуль, что precert, не запускает тяжёлые тесты и не пишет Evidence.

This file is listed under `managed` in `protocol-manifest.json`, so the installer
delivers it to every project and an upgrade refreshes it. A project whose installed
copy predates this file does not have it until it is upgraded; check
`protocolVersion` in its `protocol-manifest.json` before assuming these rules are
present there.

---

## 9. Kernel dispatch (source repository, pilot and product installs)

Kernel agent dispatches are governed by `.ai/bin/protocol-dispatch.cjs`:

- Prompts are files. A dispatch never injects prompt prose inline on the command line; the invocation carries the one pointer line: `Read and follow the file <launch>`.
- Client commands are built only by `.ai/bin/protocol-dispatch.cjs` from `.ai/docs/clients.json`.
- Flags are accepted only as verified from `--help`, with binary version and verification date recorded.
- При расхождении версий диспетчер сверяет флаги запуска, возобновления и списка моделей со справкой соответствующей команды клиента. Сверка возобновления учитывает унаследованный флаг усилия. При успехе `probe` выводит `VERSION_REVERIFIED`, а попытка в журнале запусков содержит `clientVersion.recorded` и `clientVersion.installed`. При `FLAG_MISSING` вывод называет флаг и запись в использованном реестре, которую нужно обновить. При `HELP_UNREADABLE` вывод называет команду справки.
- A new failure mode goes into the registry (`.ai/docs/clients.json`), not only into an individual run (PROTO-DEC-0050 item 3).
- Every attempt runs in a private clone with the Level-1 environment (PROTO-DEC-0070, PROTO-DEC-0077 item 3): detached HEAD, remotes removed, no-push rule enforced, and credential canaries stripped.
- Liveness is evaluated per PROTO-DEC-0075 item 5 (heartbeat progress, useful output growth, stall and hard limits).
- The old runners are superseded for new dispatches.
- Recovery follows PROTO-DEC-0075 as implemented here.
- Resolver order: For slots without an explicit route, selection evaluates ladder rungs across route data completeness, hard constraints (contextMin per PROTO-DEC-0075 item 8), floor checks (max(tiers) >= floor per PROTO-DEC-0059 item 2; tier-unknown if empty), independence exclusions (PROTO-DEC-0075 item 13), approval gates (needs-approval for owner-long-task when long=true and unapproved per PROTO-DEC-0076 item 1, PROTO-DEC-0078 item 4), and liveness probes (levels 0-1). Admissible rungs are sorted cheaper-first by largest rung number then lowest declared order. Substitutes proceed up the ladder by decreasing rung number then increasing order. Terminal cases (no admissible rung, or shortfall on kernel/certification stages) stop execution before launch per PROTO-DEC-0078 item 3 and workflowAI 1.5; escalation occurs only on verified failure per PROTO-DEC-0079 item 2.
- Supervisor recovery: Actions per failure class follow the Russian owner text and PROTO-DEC-0075 items 3, 5, 11. The attempt budget allows the primary its initial run plus one retry on retryable classes, two attempts per substitute, at most six fresh invocations in total, and resumes counted separately (up to three wakes per attempt per PROTO-DEC-0051 item 4, and one resume per crash or repair). Hard timeout stops the step as BLOCKED. Resume-first semantics govern STALL (wake pointer to `.ai/docs/dispatch/wake.md`) and PROCESS_CRASH, while INVALID_OUTPUT/VALIDATION_FAILURE triggers one repair resume with pointer to a synthesized repair file holding `.ai/docs/dispatch/repair.md` and failing check rows. Non-retryable classes (AUTH_ERROR, CONFIG_ERROR, MODEL_UNAVAILABLE, QUOTA_EXHAUSTED) fail over immediately to substitutes. RATE_LIMIT (60s wait) and NETWORK_ERROR/PROVIDER_ERROR (30s wait) retry once before failover.
- Launch pinning, completion contract, and run records: Before the first attempt, the supervisor records launch pins (HEAD commit SHA, launch file path and sha256, copyIn file hashes, dispatch sha256). Pre-attempt hash verification blocks modified inputs as `pin-changed` unless `--revise` initiates a new launch revision. A step achieves DONE only when the process exit code is recorded, all declared outputs exist and are non-empty valid UTF-8, slot validation exits 0, copied-back journal contains an `Evidence:` line, and supervisor certifies `supervisorDone`. Every settled step appends a run record satisfying `docs/specs/run-record.schema.md` to `docs/ops/RUNS.jsonl`, which serves as the source for `renderUsage` and dispatch reporting.
- Client note (vibe): never edit an entry after `record`; add a new one. Editing an existing entry invalidates the format-2 entry hash and fails verification.
- The base install (`protocol-setup.cjs`) does not carry this mechanism; the pilot and product installs carry `.ai/bin/protocol-dispatch.cjs` in their required runtime (`.ai/bin/lib/install-route.cjs`).

---

## 10. Signals ledger (source repository only)

The signals ledger `.ai/SIGNALS.md` is append-only and written only through `.ai/bin/protocol-signals.cjs`. Its line grammar lives in `docs/specs/signals-ledger.md` (one home; R-L0-12).

- Signal types (`procedure-gap`, `script-candidate`, `fall`) are recorded per PROTO-DEC-0051 items 2-4.
- Any participant can record a signal with `add`. A `Signal:` journal line is still accepted from a participant that cannot run the script, and the next `import` brings it in once by hash without modifying journals.
- At batch planning, the coordinator runs `plan --batch <id> --stamp` and records groups and dispositions with `update`; an `ESCALATE` row goes to the owner (PROTO-DEC-0051 item 2).
- A `script-candidate` is tested against the four conditions of executable rulebooks and recorded as `script:<path>` or `kept-by-assistant:<n>` (PROTO-DEC-0051 item 3).
- Falls come automatically from the kernel dispatcher upon attempt fall (PROTO-DEC-0051 item 4).
- Ledger consumers are P-L0-001 and P-L0-006; M-008 counts come from `node .ai/bin/protocol-signals.cjs count`.
- While `CLI-AGENTS.md` is installed into host projects (`managed`), `.ai/SIGNALS.md` and `protocol-signals.cjs` are registered as `source` and remain in this repository only.

---

## 11. Operator layer: launches, state tick, silence alert, processes

These tools are installed into every project (`.ai/bin/operator/`). They read files and
processes only, call no model and send nothing over the network.

**Starting an executor or a reviewer.** The standard way is the launch wrapper of the pilot
kit, `docs/ops/launch-wrapper.cjs run` (installed by `<product>/docs/ops/pilot-install.cjs`):

```
node docs/ops/launch-wrapper.cjs run --stream S --task T-302 --owner O --name N --worktree W -- CLIENT-COMMAND ARGS
```

`run` registers the wrapper and child PID, the worktree, the task and the start time
(the running record of the launch in `.ai/runtime`) and writes a terminal record on every exit. A hand-written
launcher has no record: nothing below can see it, so a dead or stuck executor stays invisible.

Переключатель auto-assignment читается из `.ai/runtime/assignment-mode.json`
основного checkout оператора либо из абсолютного `COLABUS_ASSIGNMENT_MODE_FILE`.
Путь внутри запускаемого worktree или другого package checkout отклоняется;
отсутствующий, недействительный или `off` файл сохраняет прежний запуск.
`docs/ops/assignment-mode.json` в пакете не даёт полномочий на запуск.
`cert-launch` требует явные `--client` и `--model`: для сертификаторов switch
даёт только телеметрию, не выбирает маршрут и не служит assign admission gate.
Даже включённый точный класс сертификатора не разрешает auto-assignment.

**Status.** `node .ai/bin/operator/layer.cjs status` (or `launch-wrapper.cjs status`) shows
each launch as alive, stalled, dead or exited, with the last file change, the last commit and
whether the handoff is pending. Stalled means alive with no file change in the worktree for
longer than the idle threshold, or running longer than the route p90 plus 10 percent. The
threshold is max(15 minutes, 10 percent of the route p90 duration) when at least five finished
launches of the same route exist, else 30 minutes (`operatorLayer.idle`). A finished launch
stays `handoff=pending` until the operator accepts its result:
`node .ai/bin/operator/layer.cjs accept --name N`.

The default view of `status` lists the launches that are alive, stalled or dead, every exited
launch with a pending handoff (of any age) and the launches that exited in the last 24 hours;
`status --all` prints the full history. The counts on the `RESULT` line always cover every
record. The reads are bounded so that status answers in seconds on a long-lived project: the
last change of a worktree is the newest mtime among the files git reports as changed (at most
2000 paths) and the head commit time, never a walk of the tree (files git ignores do not
count; a directory without `.git` is walked to at most 5000 entries and depth 8). Every alive
launch gets these columns; dead launches and pending handoffs share a cap of 64 distinct
worktrees, dead first, then the newest. The `RESULT` line states the filter, the caps and how
many rows went without details. `tick` and `silence` use the same reads.

**Operator report rule.** The columns "process alive" and "last change" of an operator report
come only from `status` and the tick, never from memory or an earlier report.

**State tick.** `node .ai/bin/operator/layer.cjs tick` prints one first line:

- `NEW` - the owner inbox file (`operatorLayer.ownerInbox`, default `docs/ops/OWNER-ADDENDA.md`) changed;
- `WORK` - a ready task with free launch capacity, an active task without a live launch, a dead,
  stalled or finished launch whose handoff is pending, a review file with a verdict since the
  last acknowledgement; `ESCALATE` in front when a task of `operatorLayer.criticalPath` is idle
  for twice its threshold (a local alert is written and shown);
- `NOOP` - nothing to do;
- `ERROR` - an input is unreadable (exit 1; never a false `NOOP`).

After acting, the operator runs `layer.cjs tick --ack`. The inputs come from the project adapter:
the backlog (`operatorLayer.backlog`; by default `.ai/runtime/CANDIDATES.md` when present, else a
table in `docs/backlog/BACKLOG.md` with an `ID` and a `Status` column, else task cards with a
`Status:` line under `docs/backlog/tasks/`), the worktrees, the launch records and `docs/reviews/`.

**Silence alert.** `node .ai/bin/operator/layer.cjs silence` alerts when no commit, launch,
journal, review or backlog change happened for `operatorLayer.silence.quietMinutes` (default 30)
while work is pending: it writes `.ai/runtime/operator-alert.json`, one line in
`.ai/runtime/operator-alerts.jsonl` (`layer.cjs alerts` prints them for the report) and shows a
Windows toast where available. It is local only; at most one alert per `repeatMinutes` (120).

**Schedules.** `kernel-install` registers the tick (every 15 minutes), the silence alert
(every 20 minutes), and the proxy check (every minute) in Windows Task Scheduler. On other systems it prints the three crontab lines to
add. Opt out with `"operatorLayer": { "schedules": { "enabled": false } }` in
`protocol-manifest.json`. By hand: `node .ai/bin/operator/schedule.cjs install|check|remove
--root .`. The validator warns (`CM-73`) when the schedules are not registered or the last tick
is older than twice its interval plus five minutes.

**Processes.** `node .ai/bin/operator/processes.cjs list` lists agent and MCP processes of this
project older than `operatorLayer.processes.olderThanHours` (default 6) with their CPU time.
`processes.cjs stop --pid N` stops only a PID the launch wrapper registered for a running launch.
Any other process is stopped only through a list: `list --write-list FILE` writes it, the owner
reads it, removes rows that must keep running and sets `confirmedBy` to their name, then
`stop --list FILE` stops each row whose PID, start time and name still match.

**Kernel overhead.** Run a kernel step through the meter,
`node .ai/bin/operator/layer.cjs step --task T --step validator -- node .ai/bin/protocol-validate.cjs --root .`
(`--class certification` for certification), and read the share of the task's wall time with
`layer.cjs overhead --task T`. The target is at most 5 to 10 percent; certification is counted
separately.

---

## 12. Одновременные запуски, точная голова и автоматическое назначение

**Одновременные запуски.** Несколько `launch-wrapper.cjs run` можно запускать одновременно: допуск места — одна
транзакция под замком `seat-admission` (`.ai/bin/lib/seat-slots.cjs`). Занятый реестр или корень мест (`REGISTRY-BUSY`,
`SEAT-ROOT-BUSY`) и отсутствие свободного места — это ожидание с опросом каждые `--slot-poll-sec` (по умолчанию 20
секунд) в пределах `--slot-wait-min` (по умолчанию 45 минут). После предела обёртка печатает
`SLOT REFUSED reason=SLOT_TIMEOUT …; nothing was started` и выходит с кодом 3.

**Точная голова.** Запуск, который называет `--expect-sha`, сравнивает значение с полной головой worktree
(`.ai/bin/lib/exact-head.cjs`): от 7 до 40 строчных hex-символов, и значение должно быть префиксом полной головы.
Отказы до старта клиента: `EXPECT_SHA_INVALID` (форма значения), `EXPECT_SHA_MISMATCH` (голова другая),
`HEAD_UNREADABLE` (голову не прочитать). Реестр клиентов читается снимком; если файл реестра изменился до старта
клиента, запуск отказывает `CLIENT_REGISTRY_CHANGED`, поэтому реестр не меняют во время запуска. `launch-wrapper.cjs verify`
печатает `VERIFY-REFUSED` с классом отказа, когда место отказано по имени, и не ждёт до конца срока.

**Автоматическое назначение: объявление версии 2.** Объявление `assignment-mode/1` (раздел 11) даёт только узкие
классы и телеметрию и выбор маршрута не делегирует: попытка печатает
`ASSIGN-DEFERRED reason=AA-AUTHORITY … diagnostic=mode-without-delegation` и ничего не запускает. Выбор маршрута
программе делегирует только объявление `assignment-mode/2` с `mode: "assign"`, которое называет принятый акт
владельца (`ownerAct`, блок с `Approved by:` в `.ai/DECISIONS.md`), привязано к голове пакета (`packageHead`) и к хешу
отчёта ворот (`gateReportSha256`) и живёт не больше 7 суток; просроченное объявление — закрытый режим.

Этапы окна задаёт раздел `rollout` политики назначения: этап 1 — роли implementer, fixer и reviewer риска B
до яруса T4; этап 2 — все роли риска B; этап 3 — риски A и B. Этап открывается по прошедшим часам (0/8/16/48) и по
накопленным принятым результатам (0/8/16/48) в каждом контуре, source и installed, и никогда по одному времени; окно
закрывается, когда оба контура набрали 48 из 48, и длится не больше 96 часов. Политика неизвестного (`unknownPolicy`):
верхние оценки 64000 входных и 32000 выходных токенов и 120 минут, неизвестная история — ярус 9, допустимые
неизвестные — закрытый список; client и model называются вместе или не называются вовсе (`AA-ROUTE-PARTIAL`).

Команды назначения ничего не запускают сами. Инструменты `tools/assign/` в базовую установку не входят (`source` в
`protocol-manifest.json`).

- `node tools/assign/assign-all.cjs decide --mode FILE --state FILE --request FILE --decisions FILE --package-head SHA --gate-report SHA [--now ISO]` —
  решение: выход 0 и `ASSIGN-SELECTED … effective=assign spawn=0`, выход 4 и `ASSIGN-DEFERRED reason=AA-… diagnostic=… spawn=0`,
  выход 2 — ошибка вызова.
- `node docs/ops/launch-wrapper.cjs run … --assign auto` — у флага одно значение, `auto`; без полномочия обёртка печатает
  `ASSIGN-DEFERRED reason=…; nothing was started` и выходит с кодом 4.
- `node tools/assign/task-descriptor.cjs prepare --task-file FILE --stream ID --role author [--worktree DIR] [--base REF] [--facts-root DIR]` —
  дескриптор задачи (пути, факторы, токены, минуты, история), который читает решение.
- `node tools/assign/assign-all-outcome.cjs recover --intent-dir DIR [--now ISO]` закрывает попытки, чья обёртка исчезла
  (например, после остановки ПК); `killcheck --intent-dir DIR --mode-file F [--apply] [--now ISO]` считает действия по
  исходам, а с `--apply` записывает их.
- Счёт окна (`ASSIGN-RESULT N_AA=x/96 … gate=…`) по сохранённым записям обоих контуров ведёт репозиторий-источник
  ядра; в проект команда счёта не ставится. Это отчёт, не Evidence.

---

## 13. Декомпозиция задачи: планировщик

Команды вызываются как `node .ai/bin/protocol-decompose.cjs КОМАНДА …` (файл `managed`, ставится в каждый проект).
Утверждённый план — запись `decomposition/2`. Команды планировщика:

- `propose --task-file TASK --quota-request Q [--choice-rank N] --root DIR` — место planner для закоммиченного входа
  задачи, записанное как `planner-run/1` рядом с записью; ничего не запускает.
- `preview RECORD --quota-request Q [--choice CHILD:ROLE=RANK ...] --root DIR` — печатает `decompose-preview/1` в stdout
  и его хеш в stderr.
- `approve RECORD --expect HASH --owner OWNER --act PROTO-DEC-NNNN --quota-request Q [--choice CHILD:ROLE=RANK ...] --root DIR` —
  утверждение по хешу из `preview` и принятому акту владельца; утверждение привязано к корню проекта.
- `budget raise RECORD --attempts N --rounds N --total-attempts N --total-rounds N --approval FILE --root DIR` и
  `close RECORD --reason TEXT --disposition abandoned|external-assembly --approval FILE --root DIR`.
- `children run RECORD --assign advise|auto --worktree-root DIR --owner OWNER --quota-request Q [--choice CHILD:ROLE=RANK ...] --root DIR` —
  запуск готовых детей: в режиме `advise` автора каждого ребёнка называет оператор по напечатанным спискам, в режиме
  `auto` берётся первый ранг движка; маршрут и квота спрашиваются заново перед каждым стартом.

В режиме совета оператор называет ранг каждого напечатанного списка (`--choice`), в режиме назначения берётся ранг 1.
Пределы плана (`.ai/bin/lib/decompose-planner.cjs`): от 2 до 8 детей, глубина 1, не больше 4 одновременно, ребёнок не
больше 240 минут и 32000 токенов, задание ребёнка не больше 65536 байт. Отказ печатается строкой
`DECOMPOSE-REFUSED CODE WHERE: DETAIL` и даёт выход 1; запись при отказе не меняется. Писатель записи держит рядом файл
`<запись>.writer-lock`; оборванная запись оставляет его, и следующий писатель получает `DPF_WRITE_CONFLICT`. Ни возраст,
ни повтор этот замок не снимают: его снимают вручную после разбора, что оборвалось.
