# Security

## Scope

This protocol installs hooks that run on your machine whenever an agent starts
or finishes a session, plus scripts that read and write files in the project.
Сетевые обращения зависят от запущенного инструмента и настроенных каналов.
Перед установкой проверьте следующие границы.

## Сеть и учётные данные

- `docs/ops/channels-verify.cjs` по явному запуску читает доступные ключи из
  окружения и хранилища ОС. Для каждого различного значения ключа сервиса он
  делает один GET на endpoint `key.verify` из `docs/ops/channels-catalog.json`:
  OpenRouter, Groq, Cerebras, SambaNova, Together, Ollama, Odirouter, Vercel,
  DeepSeek, Hugging Face, Cloudflare, GitHub или Telegram. Ключ передаётся
  только разрешённому HTTPS host этого сервиса: в Bearer header, для Telegram
  в пути `getMe`. Редиректы не выполняются, таймаут — 15 секунд. Сервисы без
  проверенного endpoint пропускаются. Инструмент печатает состояние и доступные
  сведения об аккаунте/балансе, маскирует значения ключей и не пишет файлов.
- `channels-wizard.cjs` предлагает сохранить или заменить ключ через
  `channels-keys.cjs`; пропуск — ответ по умолчанию. Значение вводится скрыто
  (при работе через pipe — через stdin), либо берётся из выбранной переменной
  окружения по явному ответу `e`. Хранилище: Windows Credential Manager,
  macOS Keychain или Linux libsecret; имя — `COLABUS_<SERVICE>_<ALIAS>`.
  Каталог в Git содержит имена и endpoints, а не значения. Мастер открывает
  страницу провайдера только по ответу `o`, запускает login клиента только по
  `y`, а сетевую проверку предлагает в конце с ответом «нет» по умолчанию.
- `channels-env.cjs run` читает сохранённые ключи в окружение дочерней команды.
  При запуске модельного CLI провайдер получает запрос и контекст, переданный
  этому клиенту; адрес и обработку данных определяют клиент и выбранный маршрут.
  Фильтр вывода скрывает точные копии внедрённых значений, но не их преобразования.
- `.ai/bin/ops-tools/proxy-health.cjs` проверяет локальный HTTP endpoint
  `/v1/models` (по умолчанию `127.0.0.1:8317`) без ключа и inference-запроса.
  `mcp-wiring.cjs doctor` проверяет настроенные локальные MCP-серверы через
  initialize/tools-list по HTTP или запуск собственного stdio-сервера;
  `--no-probe` отключает эти пробы. Это также сетевой трафик, хотя он локальный.

## Фоновые задания

После успешной установки `docs/ops/kernel-install.cjs` вызывает
`.ai/bin/operator/schedule.cjs install`. На Windows по умолчанию регистрируются
задания текущего пользователя `CoLabus-<project>-<hash>-tick` (15 минут),
`-silence` (20 минут) и `-proxy` (1 минута, локальная проверка выше).
Интервалы и включение задаются `operatorLayer.schedules` в
`protocol-manifest.json`; `enabled: false` отключает регистрацию,
`proxyEnabled: false` исключает proxy-задание. Состояние регистрации сохраняется
в runtime receipt, который создаётся на хосте после настройки scheduler.
`COLABUS_SCHEDULER=dry` только моделирует регистрацию, `off` её отключает;
для временных установок backend по умолчанию dry. На других ОС backend cron
печатает строки для ручного добавления владельцем.

## Reporting

Report a suspected vulnerability privately through GitHub's security advisory
form on this repository rather than opening a public issue. Include the commit,
the platform, and the smallest reproduction you have.

## What to check before adopting it

- The hooks execute `.ai/bin/protocol-hooks.cjs` from your checkout. Read it.
  A hook runs with your permissions every session.
- `.claude/settings.json` and `.codex/hooks.json` are merged into whatever you
  already have. Review the diff; the protocol's entries are the only ones it
  adds.
- Codex will not run project hooks until you trust them in the host. That step
  is yours, and the installer cannot take it for you.
- Nothing in `.ai/runtime/` is trusted input. It is session scratch space and
  is excluded from Git.

## Secrets

Инструменты каналов читают и сохраняют ключи, как описано выше. `.gitignore` gains rules
for `.env`, key and certificate files so that session tooling does not commit
them by accident. That is a convenience, not a guarantee: review `git status`
before you commit, as you would anyway.
