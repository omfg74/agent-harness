# agent-harness — каркас для ИИ-агента в OpenCode

Готовая к копированию настройка [OpenCode](https://opencode.ai): плагины-перехватчики,
скиллы и скрипт деплоя, которые превращают «агента в чате» в устойчивый каркас
(**Agent Harness**) — по мотивам доклада Anthropic
[«Перестаньте строить агентов — стройте навыки»](https://www.youtube.com/watch?v=KqvOb7xDeOc)
и эксперимента LangChain на Terminal-Bench 2.0 (одна и та же модель: 52,8% vs 66,5%
только за счёт каркаса вокруг неё).

Идея простая: **не стройте агентов под каждую задачу — соберите один сильный каркас
и полку переносимых навыков.**

## Пять узлов каркаса → что здесь это закрывает

| Узел (из доклада) | Реализация в этом репозитории |
|---|---|
| 1. Цикл агент→инструмент | Сам OpenCode |
| 2. Ориентация в среде до первого шага | Скилл-паттерн «сначала контекст» (см. ниже) + граф кода, если нужен |
| 3. Перехватчики на лету | Плагин [`loop-breaker`](plugins/loop-breaker/) — обрывает мёртвые петли |
| 4. Принудительная самопроверка | Плагин [`verify-gate`](plugins/verify-gate/) — не даёт заявить «готово» без реальной проверки |
| 5. Границы и права | `permissions` в `opencode.json` (пример в README ниже) |
| Память вне чата («смена смен») | Скилл [`long-task`](skills/long-task/) — `REQUIREMENTS.md` + `PROGRESS.md` |
| Навыки вместо агентов | Полка [`skills/`](skills/) + конвейер [`bin/dockge-deploy`](bin/dockge-deploy) |

## Состав

```
agent-harness/
├── skills/                    # полка навыков (папки с SKILL.md)
│   ├── long-task/             #   режим «смены смен» для многочасовых задач
│   ├── deploy-server/         #   деплой на сервер через Docker/Dockge
│   ├── verification-before-completion/  # как проверять результат
│   ├── systematic-debugging/  #   методика отладки вместо хаотичных правок
│   ├── receiving-code-review/ #   работа с фидбеком ревью
│   └── superpowers-complex-workflow/    # тяжёлые multi-repo задачи
├── plugins/
│   ├── verify-gate/           # инструмент finish_check: гейт перед «готово»
│   │   └── INSTALL.md         #   инструкция установки для LLM-агента
│   └── loop-breaker/          # детектор и обрыв мёртвых петель
│       ├── schema.ts          #   параметры детекторов
│       └── INSTALL-LLM.md     #   инструкция установки для LLM-агента
├── bin/
│   └── dockge-deploy          # детерминированный конвейер деплоя (bash)
└── prompts/                   # спецификации, по которым это написано
    ├── verify-gate.md
    ├── loop-breaker.md
    └── dockge-deploy.md
```

## Как это было сделано

Каждый компонент реализован отдельной сессией OpenCode по своей спецификации из
[`prompts/`](prompts/) — спецификация отдавалась агенту как есть, код писался агентом:

| Компонент | Сессия-реализация (OpenCode) | Спецификация |
|---|---|---|
| `verify-gate` | «Verify-gate плагин для OpenCode» — `ses_d5ba41f43ffdps0EupPNYQPSPC` | [prompts/verify-gate.md](prompts/verify-gate.md) |
| `loop-breaker` | «loop-breaker plugin для OpenCode» — `ses_d5ba2bed6ffdNOwHpcMfRfGNxA` | [prompts/loop-breaker.md](prompts/loop-breaker.md) |
| `dockge-deploy` | «скрипт dockge-deploy для деплоя на сервер» — `ses_d5b9f9dc2ffd5MwyOA4r56hFuT` | [prompts/dockge-deploy.md](prompts/dockge-deploy.md) |

Идентификаторы сессий локальны (`~/.local/share/opencode/`), но подход воспроизводим:
детальная спецификация с API-контрактом, эвристиками и обязательным планом проверки —
в промпт, готовый код — из соседнего чата. У обоих плагинов есть `INSTALL*.md` —
самоописания, рассчитанные на установку LLM-агентом.

## Установка

Нужен установленный [OpenCode](https://opencode.ai).

### 1. Скиллы

```bash
cp -r skills/* ~/.config/opencode/skill/
```

Каждый скилл — папка с `SKILL.md`: frontmatter (name, description с триггерами) + инструкция.
OpenCode показывает модели только description, полная инструкция загружается по надобности
(progressive disclosure) — поэтому длинные процедуры живут здесь, а не в AGENTS.md.

### 2. Плагины

```bash
cp -r plugins/verify-gate plugins/loop-breaker ~/.config/opencode/plugins/
```

OpenCode подхватывает папки из `plugins/` автоматически. Зависимости (`@opencode/plugin`)
ставятся в папку плагина:

```bash
cd ~/.config/opencode/plugins/verify-gate && npm install
cd ~/.config/opencode/plugins/loop-breaker && npm install
```

Плагин `verify-gate` регистрирует инструмент `finish_check` и добавляет в контекст
правило «завершение задачи всегда через проверку». Плагин `loop-breaker` следит за
вызовами edit/write/shell и блокирует повторы: та же правка дважды, та же падающая
команда, ping-pong правок одного файла — модель получает запрет повторить действие
и требование сменить гипотезу.

Аварийные выключатели: `VERIFY_GATE_OFF=1` и `LOOP_BREAKER_OFF=1`.

### 3. Скрипт деплоя

```bash
cp bin/dockge-deploy ~/.local/bin/ && chmod +x ~/.local/bin/dockge-deploy
```

Конвейер вместо рассуждений: preflight → SSH → проверка портов → rsync стека →
`docker compose up -d --build` → health-check. Каждая стадия падает с кодом и подсказкой,
машиночитаемый финал (`DEPLOY_OK ...` / `DEPLOY_FAIL stage=5 code=50 hint=...`) — агент
при сбое читает одну строку, а не блуждает по логам. При падении сборки старая версия
стека продолжает работать (rollback бесплатно: build идёт до пересоздания контейнеров).

```bash
dockge-deploy --project ~/Projects/my-app --host <адрес-сервера> --port 8123 [--dry-run]
```

Адресация не зашита: `--host` передаётся явно, либо задаётся `DOCKGE_HOST_PREFIX`
(тогда работает сокращение `--server N` → `<prefix>.N`), пользователь SSH —
`--user` или `DOCKGE_SSH_USER`, ключ — `DOCKGE_SSH_KEY` (по умолчанию
`~/.ssh/id_ed25519`).

### 4. Минимальный AGENTS.md

Длинные процедуры — в скиллы, в AGENTS.md только правила и указатели (иначе контекст
гниёт — точность падает задолго до лимита окна):

```markdown
# Жёсткие запреты

- Деньги: никаких покупок/подписок/списаний. Исключение — уже оплаченная и
  настроенная инфраструктура (модели сессии, настроенные API).
- Интернет: без явного разрешения пользователя ничего не отправлять наружу.

# Завершение задачи

- Готово = только после успешной проверки (тесты/сборка/запуск) и вызова finish_check.
```

### 5. Права (узел 5)

Пример `permissions` в `opencode.json` — модель предлагает, каркас решает:

```json
"permissions": [
  { "action": "shell", "resource": "*git push*", "effect": "ask" },
  { "action": "shell", "resource": "*dockge-deploy*", "effect": "ask" }
]
```

## Как это себя ведёт

- **Мёртвая петля**: агент третий раз вносит ту же правку → loop-breaker блокирует
  четвёртую с требованием сменить гипотезу. Лёгкий ретрай (одна повторная попытка
  упавшей команды) разрешён.
- **Преждевременная победа**: агент отрапортовал «готово» → verify-gate требует
  сначала реальную проверку; если проверки не было — отчёт отклоняется с инструкцией.
- **Гниение контекста**: процедуры вынесены из AGENTS.md в скиллы; на длинных задачах
  long-task ведёт память в `REQUIREMENTS.md`/`PROGRESS.md`, которые переживают
  компакцию и перезапуск сессии.
- **Хрупкий зоопарк агентов**: один каркас + полка навыков; предсказуемые задачи
  (деплой) — конвейером (`dockge-deploy`), открытые — агентом. Тест: если задачу можно
  нарисовать блок-схемой — это workflow, а не агент.

## Адаптация

- Спецификации плагинов лежат в [`prompts/`](prompts/) — их можно отдать любому агенту,
  чтобы повторить/расширить реализацию под свою версию OpenCode (API плагинов проверен
  на `@opencode/plugin` 2.0.16).
- Скиллы переносимы между проектами и машинами — это просто папки с текстом.
- Свои навыки пишет не обязательно программист: `SKILL.md` — это изложенный стандарт
  работы («как я делаю X»), плюс при желании пара скриптов рядом.

## Благодарности

- [«Почему инженеры перестали строить ИИ-агентов и что вместо?»](https://www.youtube.com/watch?v=KqvOb7xDeOc) — Mindrift Noir
- Barry Zhang, Mahesh Murag (Anthropic), AI Engineer: «Build agents with the Claude Agent SDK» — «stop building agents, build skills»
- Anthropic: Building effective agents; effective context engineering for AI agents
- LangChain: эксперимент на Terminal-Bench 2.0
