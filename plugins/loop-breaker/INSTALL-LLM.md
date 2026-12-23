# Установка loop-breaker (инструкция для LLM-агента)

Плагин OpenCode: обрыв мёртвых петель агента (doom loops). Повторяющиеся одинаковые
правки и падающие команды блокируются на уровне каркаса, модель получает предписание
сменить план. Детали поведения — в комментариях `index.ts`.

Установи плагин, выполнив шаги ниже. Не редактируй код плагина.

## Шаги

1. Скопируй/склонируй этот репозиторий в каталог плагинов OpenCode так, чтобы
   получился путь `~/.config/opencode/plugins/loop-breaker/` с файлами
   `index.ts`, `schema.ts`, `package.json`, `tsconfig.json`.

   Если репозиторий клонируется в другое место:
   ```bash
   git clone <URL репозитория> ~/.config/opencode/plugins/loop-breaker
   ```

2. Установи зависимости (нужен доступ к npm registry):
   ```bash
   cd ~/.config/opencode/plugins/loop-breaker && npm install
   ```
   Важно: `npm install` должен быть выполнен ДО первого запуска OpenCode с плагином.
   Если плагин был виден харнесу раньше установки зависимостей, резолвер может
   закэшировать «пакет не найден» — в этом случае перезапусти OpenCode.

3. Подключи плагин в конфиге `~/.config/opencode/opencode.json` — добавь путь
   в массив `plugins` (порядок не важен):
   ```json
   "plugins": [
     "/home/<user>/.config/opencode/plugins/cursor-plan",
     "/home/<user>/.config/opencode/plugins/verify-gate",
     "/home/<user>/.config/opencode/plugins/loop-breaker"
   ]
   ```
   Если массива `plugins` нет — создай его с одной этой записью.

4. Перезапусти OpenCode (или открой новую сессию) и проверь установку:
   ```bash
   grep "loop-breaker" ~/.local/share/opencode/log/opencode.log | tail
   ```
   Ожидается строка `msg="loading plugin" id=.../loop-breaker` без следующей за ней
   `failed to load plugin`. Файл лога может называться иначе — ищи свежий `*.log`
   в `~/.local/share/opencode/log/`.

## Проверка работы (опционально)

5. Юнит-проверка детекторов без LLM:
   ```bash
   cd ~/.config/opencode/plugins/loop-breaker && npx tsc --noEmit && npm test
   ```
   Ожидается `OK: все проверки детекторов прошли`.

6. Живая проверка: в сессии агента выполни одну и ту же падающую команду три раза
   (например `python3 /tmp/opencode/xyz.py` с несуществующим файлом). Третий вызов
   должен вернуть ошибку `ОБРЫВ ПЕТЛИ (doom loop) ...`. Другие команды при этом
   проходят свободно.

## Отключение

- Полный аварийный обход: переменная окружения `LOOP_BREAKER_OFF=1` перед запуском
  OpenCode — плагин не регистрирует хуки и полностью пассивен.

## Ограничения

- Состояние трекера в памяти процесса: перезапуск OpenCode сбрасывает окно вызовов.
- Не блокируются: чтения (`read`/`grep`/`glob`), вопросы пользователю, `finish_check`,
  первые попытки любых действий.
- Зависимость только `@opencode/plugin ^2.0.16`, внешних сервисов нет.
