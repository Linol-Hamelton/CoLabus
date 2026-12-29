---
id: P-L2-002
version: 0.11
title: Choose the executor, model and effort for a task before it is launched
layer: L2
type: procedure
status: active
owner_approval: PROTO-DEC-0158
decision: [PROTO-DEC-0158, PROTO-DEC-0160, PROTO-DEC-0165, PROTO-DEC-0306, PROTO-DEC-0336, PROTO-DEC-0338, PROTO-DEC-0348, PROTO-DEC-0382]
roles: [all]
stages: [triage, dispatch]
triggers: [stage-enter:triage]
inputs: [task-frame, journal]
outputs: [task-frame, journal]
back_edges: [7>5/1/owner]
enforcement: P
script_candidate: no:4
evidence_class: [B, C]
evidence: [PROTO-DEC-0047, PROTO-DEC-0055, PROTO-DEC-0058, PROTO-DEC-0059, PROTO-DEC-0072, PROTO-DEC-0074, PROTO-DEC-0075, PROTO-DEC-0086]
cost_basis: unknown
---

# P-L2-002 Choose executor, model and effort

The record metadata declares its status, applicability and approval basis.

## Purpose

Each task runs in a new session with model and effort named explicitly
(PROTO-DEC-0055 item 5). Complexity determines the tier; that tier and the other
roles determine model selection. Rotation between steps provides different model
perspectives. Record those choices and verify the actual client settings.

## Rules

- R-L2-002.1. Apply steps 2–3 before launch (the task-facts selection rule).
- R-L2-002.2. One role per model per task.
- R-L2-002.3. Prefer another model of the same required tier at each next step.
- R-L2-002.4. Name model and effort at launch. Never switch models in session.
- R-L2-002.5. First journal line, actual values: `Launch: model=<id> effort=<value|unknown> client=<client>`.
  Report any frame mismatch as `Tier-mismatch:` and request relaunch.
- R-L2-002.6. Choose by tier, role and rotation, never brand.
- R-L2-002.7. Назначение по `assignment-mode/2` или `assignment-mode/1` в пределах `assignClasses`.
- R-L2-002.8. Закрепить входы.
- R-L2-002.9. Проверить допуск до рейтинга.
- R-L2-002.10. Выбор даёт `decide`. Оболочка с `--dry-run` его не проверяет.
- R-L2-002.11. Одно намерение на маршрут попытки.

## Steps

1. **Frame** (coordinator). The task frame exists with goal, scope and risk class.
<!-- selection-policy:begin -->
<!-- Generated from docs/ops/selection-policy.json sha256:4a528b4b562c01d9a2cf403f29ca3e406704cba55b2e0f7912414a1fba7c8294; do not edit. -->
2. **Score** (coordinator). Use the single pure calculation in `tools/assign/complexity.cjs`
   with `docs/ops/selection-policy.json`. Record all six complexity scores (0..2) in the task frame:
   protectedPaths, novelty, reversibility, ambiguity, coupling, independentJudgement. Volume (lines/files) never raises or lowers a tier.
   Missing deciding facts stay named unknown, with neutral scores and at most 1 extra tier;
   uncertainty alone never creates T9; route capability remains a hard constraint.

| Factor | 0 | 1 | 2 |
|---|---|---|---|
| Protected paths | none | tests or kernel documents | `.ai/`, validator, gates, hooks |
| Novelty | precedent exists | partial | none |
| Reversibility | trivial revert | revert with migration | irreversible or external |
| Ambiguity | no open question | 1-2 | ≥ 3 or conflicting sources |
| Coupling | one layer | two layers | ≥ 3 layers |
| Independent judgement | the work follows a precise specification or a fixed procedure | review or critique that another participant checks | a judgement others rely on without re-deriving it: certification, architecture, or a high-responsibility synthesis, specification or audit |

The frame records six facts (PROTO-DEC-0074 item 4, 0075 item 8). Volume and paths have no weight. Check context, modality, tools, route capability and language support separately.

3. **Tier** (coordinator). Add the declared novelty and ambiguity (PROTO-DEC-0382).
   Sums 0 through 4 give T4, T5, T7, T8, T9 respectively.
   Record the tier and the factors in the frame. L1 roles use roleBindings in the same policy;
   they carry no independent table. Loading profile levels 1..4 are not model tiers T1..T9.

Certification, kernel authors and a review-only task take the rubric's tier unless another rule sets a higher floor (PROTO-DEC-0072).
<!-- selection-policy:end -->
4. **Exclude** (coordinator). List the models that already hold a role in this task (R-L2-002.2).
5. **Choose** (coordinator, or the owner when the owner launches). From the tier map, take an
   available model of the tier that is not excluded, preferring one different from the previous
   step's model (R-L2-002.3). Choose the effort the map gives for the tier. Write both in the frame.
6. **Launch** (dispatcher or owner). Name the model and effort at launch (R-L2-002.4).
7. **Confirm** (the executor). First journal line as R-L2-002.5. On a mismatch, the coordinator
   relaunches once (back edge 7>5); a second mismatch goes to the owner.

## Tier table

The table is built by P-L3-002 (model discovery), never filled from memory or preference
(PROTO-DEC-0058). Per provider it has nine tiers: three model ranks (workhorse, second,
flagship) times three effort levels (minimum, middle, maximum). The model rank comes first
(PROTO-DEC-0059):

> The ranks T1-T9 are relative inside one provider: "T7" of one provider does not name the same
> capability as "T7" of another (PROTO-DEC-0086 item 5, recorded as an input of this revision).
> PROTO-DEC-0059 is unchanged.

| | minimum | middle | maximum |
|---|---|---|---|
| workhorse | T1 | T2 | T3 |
| second | T4 | T5 | T6 |
| flagship | T7 | T8 | T9 |

The current table, with a source for every cell, is `.ai/core/L3-tools/trial/MODEL-MATRIX.md`
(an optional host input; the product does not ship it). This
procedure reads it and never copies it (R-L0-12).

Автоматический план строит `node docs/ops/l3-select.cjs plan --role certifier-strong --class A --task task.json --exclude-families openai --now ISO`.
Вход `task.json` имеет схему `selection-task/1`; семь документов и переданное время входят в хеш снимка.
Семейства участников исполнения и управления передаются в `--exclude-families` явно.
План показывает требуемый уровень, выбранную модель, усилие, причины исключений и порядок `--fallback`.
Матрица не входит в продукт; лестница и квоты заполняются проверенными данными проекта.
Пустые данные дают именованный отказ либо `no-admissible-route`; план не запускает клиента.

## Automatic assignment (assignment-mode/2)

- **R-L2-002.7.** Для `assignment-mode/2` нужны действующая декларация проекта в режиме `assign`,
  утверждённое решение владельца и допуск класса задачи на указанном этапе и в `assignClasses`.
  Для `assignment-mode/1` сохраняется назначение при `--assign auto` без явного маршрута,
  в режиме `assign` и только из непустого списка `assignClasses`. Версия 1 допускает лишь
  implementer и fixer класса B уровней T1–T4 с известными факторами и без защищённых путей.
- **R-L2-002.8.** В версии 2 оболочка фиксирует хеши входов выбора. При отсутствии обязательного
  описания задачи или запроса квоты программа отказывает с указанием причины.
- **R-L2-002.9.** Для reviewer, critic и certifier программа исключает семейства автора и
  исправителя, для certifier также семейства предварительного рецензента и оператора.
  До ранжирования она проверяет независимость читателей, покрытие задачи, окно контекста,
  способ оплаты и подтверждение маршрута. При явном выборе проверяется только указанная
  пара клиента и модели. Допустимы `local`, `subscription`, `subscription-pool` и `token-plan`.
- **R-L2-002.10.** Команда `node tools/assign/assign-all.cjs decide` с входами запроса вычисляет
  решение без запуска и при отказе сообщает причину и `effective=advise`.
  Пробный запуск оболочки с `--dry-run` заканчивается до выбора маршрута версии 2.
- **R-L2-002.11.** На каждый маршрут попытки программа сохраняет отдельное намерение.
  Перед созданием процесса оболочка отмечает начало запуска, после создания записывает PID.
  Дочерний процесс сверяет маршрут с сохранённой записью, её хешем и PID родителя.

При декларации версии 2 оболочка передаёт выбор и подготовку запуска программе назначения.
Программа проверяет уровень задачи по факторам сложности, классу риска и ограничениям роли.

1. **Входы.** Через `tools/assign/assign-all-inputs.cjs` оболочка собирает задачу и описание,
   версии кода, класс риска, кандидатов, подтверждения маршрутов, данные о местах и квоте,
   декларацию, состояние, политику и решения владельца. Модуль `tools/assign/assign-all-metrics.cjs`
   запрашивает отчёт измерений и сверяет его с декларацией и политикой.
2. **Выбор.** После проверки фактов и фильтров R-L2-002.9 программа `tools/assign/assign-all.cjs`
   рассматривает до трёх первых кандидатов рейтинга. При неизвестном объёме она закладывает
   64 000 входных и 32 000 выходных токенов. Неизвестное или недостаточное окно исключает
   кандидата с причиной `upper-bound-inapplicable` (при явном выборе с префиксом `explicit-`).
   Если выбрана пара сертифицирующих рецензентов класса A, оболочка одного запуска
   возвращает `paired-launch-required` до резервирования.
3. **Подготовка.** Модуль `tools/assign/assign-all-launch.cjs` резервирует место, затем квоту,
   формирует запись `launch-assign/2` и сохраняет намерение.
4. **Контроль и запуск.** Перед запуском оболочка сверяет хеши входов, блокировку, место,
   квоту и маршрут в аргументах дочернего процесса, затем делает отметки по R-L2-002.11.
5. **Итог.** Модуль `tools/assign/assign-all-outcome.cjs` принимает итог попытки однократно.
   По PROTO-DEC-0348 п. 5 вместо окна активации действуют измерения каскада на реальных
   задачах отдельно в ядре и в установленном проекте относительно рабочей версии GPT Sol.
   Для каждого этапа нужны решение владельца и проверка `cascade-metrics` (rollout версии 2).
   Доля принятых задач не ниже базовой, доля ложных приёмок и стоимость на задачу не выше,
   вызовов сильных моделей на задачу не более 40 % от базы. Медиана времени не превышает
   трёх базовых медиан, 90-й процентиль — пяти базовых 90-х процентилей.
   Счётчик принятых результатов не открывает этап по времени или числу работ.
   `stageOf` возвращает 0, `gate` — `BLOCKED` с причиной `cascade-metrics-required`.

## Stop conditions

- No available model of the tier is left after step 4: go to P-L0-002 (the owner decides).
- The frame is missing: the tier cannot be computed.

## Back edges

- `7>5/1/owner`: a launch that does not match the frame is relaunched once; a second mismatch goes
  to the owner.

## Evidence

Effort scales differ by client (PROTO-DEC-0047 item 9, PROTO-DEC-0056 item 2).
Independent judgement replaced Size among the six recorded factors (PROTO-DEC-0074 item 4 and PROTO-DEC-0075 item 8).
Under PROTO-DEC-0382 item 1, the sum of novelty and ambiguity sets the whole task tier.
Sums 0, 1, 2, 3 and 4 give T4, T5, T7, T8 and T9 respectively. Volume has no weight.
Trial M-007 predates both changes and does not establish provider availability.

## Risks

| Risk | Likelihood | Impact | Coverage | Cost | Residual |
|---|---|---|---|---|---|
| The rubric under-rates protected work | medium | high | separate risk classification and review gates | none | judgement in scoring |
| A tier cell is wrong | medium | medium | cells come only from P-L3-002 with their source and date; mismatch lines | one relaunch | provider information that is itself wrong |
| Rotation leaves no model of the tier | low | medium | stop to the owner | owner attention | — |

## Change log

- 0.1 — 2026-09-24
- 0.2 — 2026-09-24
- 0.3 — 2026-09-24
- 0.4 — 2026-09-25
- 0.5 — 2026-09-26
- 0.6 — 2026-10-03
- 0.7 — 2026-10-04
- 0.8 — 2026-10-05
- 0.9 — 2026-12-08
- 0.10 — 2026-12-28
- 0.11 — 2026-12-28
