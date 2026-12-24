---
name: deploy-server
description: Деплой в Docker/Dockge по явному запросу на конкретный сервер.
disable-model-invocation: true
---

Уточни только недостающие цель, стек и опубликованный порт. Для плана: `dockge-deploy --project DIR --host HOST --port PORT --dry-run`. Для запрошенного деплоя убери `--dry-run`; не добавляй `--adopt-existing` или `--skip-health` без запроса.

Сообщи итоговый `DEPLOY_*`: при сбое — стадию и причину, при успехе — URL и статус health-check.
