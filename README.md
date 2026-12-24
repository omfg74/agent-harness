# agent-harness

Два плагина для OpenCode, короткие навыки и конвейер деплоя в Dockge. Навыки не дублируют `AGENTS.md`: автоматически видны только отладка, проверка и обработка замечаний ревью. Остальные загружаются явно: `@long-task`, `@review-diff`, `@superpowers-complex-workflow`, `@deploy-server`, `@obsidian-agent-release`.

## Установка

В клоне репозитория запусти `npm ci` (Node.js ≥22.19). Для OpenCode **2.6.7** добавь абсолютные пути в существующий `~/.config/opencode/opencode.jsonc`, сохранив другие записи:

```jsonc
{
  "plugins": [
    "/path/to/agent-harness/plugins/verify-gate",
    "/path/to/agent-harness/plugins/loop-breaker"
  ],
  "skills": ["/path/to/agent-harness/skills"]
}
```

Это использует один checkout и lockfile. Копировать плагины или навыки в глобальные папки не нужно; стандартная папка навыков OpenCode v2 — `~/.config/opencode/skills/`. Проверка загрузки: `opencode2 plugin list` или `opencode plugin list`, если CLI установлен под этим именем.

`verify-gate` проверяет `finish_check`, а не финальный текст. После правок засчитывается отдельная команда проверки с подтверждённым кодом `0`. Укажи каталог в параметре shell, не через составную команду. Результат `skipped` не означает, что проверка прошла. Для своих команд можно задать `VERIFY_GATE_EXTRA_PATTERNS` (шаблоны начала команды через `|`).

`loop-breaker` останавливает повтор тех же правок, циклы A→B→A→B и повтор падений команды в том же рабочем каталоге. Серия разных правок даёт предупреждение в stderr. Аварийное отключение при старте: `VERIFY_GATE_OFF=1` или `LOOP_BREAKER_OFF=1`. Состояние хранится в процессе, плагины не заменяют права OpenCode.

## Dockge

```bash
mkdir -p ~/.local/bin
install -m 755 bin/dockge-deploy ~/.local/bin/
dockge-deploy --project ./my-app --host HOST --user USER --port 8080 --dry-run
```

На клиенте нужны `ssh`, `rsync`, `jq`, `sha256sum` и для HTTP-проверки `curl`; на сервере — `rsync` и Docker Compose. Compose должен публиковать `--port`; флаг не меняет маппинг. Укажи `--health-path /ready`, если у приложения отдельный endpoint. Без `--skip-health` успех требует состояния контейнеров и HTTP 2xx с машины запуска.

Синхронизация управляет файлами стека через `rsync --delete`. Храни серверный `.env` на сервере и данные приложения вне синхронизируемого дерева. Не добавляй в проект ключи или другие секреты. Скрипт проверяет метку владельца перед записью. Если обновляешь **свой** старый стек без метки, сначала просмотри `--dry-run --adopt-existing`, затем явно добавь `--adopt-existing` к первому запуску. Для деплоя одного проекта из разных каталогов или машин укажи одинаковый `--project-id` с первого запуска; по умолчанию идентификатор зависит от абсолютного пути.

Убери `--dry-run` для реального деплоя. Итог — `DEPLOY_DRYRUN_OK`, `DEPLOY_OK ... health=verified|skipped` или `DEPLOY_FAIL ...`. Сборка идёт отдельно от запуска; автоматического отката файлов или контейнеров нет.

## Проверка

`npm ci` → `make verify` (typecheck, тесты хуков и деплоя с заглушками). Загрузка в реальном OpenCode без модели: `npm exec --yes --package=@opencode/cli@2.6.7 -- bash test/opencode-smoke.sh`.

[`prompts/`](prompts/) — исторические спецификации, не руководство по текущему поведению. Идея полки навыков — из доклада Anthropic «Stop Building Agents, Build Skills».
