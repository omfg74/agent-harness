// verify-gate — плагин OpenCode: принудительный гейт проверки перед завершением задачи.
//
// Проблема: скилл verification-before-completion — это «просьба», модель может её
// проигнорировать. Плагин делает самопроверку принудительной на уровне каркаса:
// модель не имеет права отчитываться «готово/сделано/починил», пока после последней
// правки кода не прошла успешная проверка (тесты / сборка / запуск).
//
// Как работает:
// 1. Хуки execute.before/after пассивно трекают вызовы инструментов (никогда не бросают
//    ошибки): мутаторы (edit/write/patch) увеличивают lastMutationSeq, успешные вызовы
//    shell/bash с командой, распознанной как проверка, — lastVerifySeq.
// 2. Через ctx.tool.transform регистрируется tool `finish_check` — единственная точка,
//    где гейт блокирует: если правки были, а проверки после них не было — Tool.Error
//    с инструкцией, текст которой видит модель.
// 3. Через ctx.session.hook("context") в system дописывается короткое напоминание,
//    иначе модель не будет вызывать finish_check.
//
// Ограничения:
// - Состояние в памяти процесса (Map по sessionID): перезапуск OpenCode обнуляет
//   счётчики — это нормально, гейт просто снова начнёт копить события.
// - Любая внутренняя ошибка плагина — fail-open (проверка пропускается) с логом в stderr.
// - Плагин ничего не запускает сам, только анализирует уже выполненные вызовы.
// - Аварийный обход гейта: env VERIFY_GATE_OFF=1.
// - Расширение эвристики проверок: env VERIFY_GATE_EXTRA_PATTERNS="regex|regex"
//   (регистронезависимые фрагменты, разделитель |).

import { Tool } from "@opencode/schema/tool"
import type { Context as PluginContext, Plugin as PluginDef } from "@opencode/plugin/promise/plugin"

// --- Эвристика «это проверка» ------------------------------------------------

// Сильные паттерны: совпадение с любой частью составной команды (разбитой по &&, ;, |)
// считает вызов shell/bash успешной проверкой. Регистронезависимо, по границам слов.
// Список расширяем через env VERIFY_GATE_EXTRA_PATTERNS (разделитель |).
const VERIFY_PATTERNS: RegExp[] = [
  // тесты
  /\bpytest(-[\w-]+)?\b/,
  /\bpython3?\s+-m\s+pytest\b/,
  /\bnpm\s+test\b/,
  /\bnpm\s+run\s+test\S*/,
  /\b(vitest|jest)\b/,
  /\bcargo\s+test\b/,
  /\bgo\s+test\b/,
  /\bmvn\s+test\b/,
  /\bgradlew?\s+test\b/,
  /\bphpunit\b/,
  /\brspec\b/,
  /\bmix\s+test\b/,
  /\bdotnet\s+test\b/,
  // типы / линт
  /\btsc\b/,
  /\bmypy\b/,
  /\bruff\b/,
  /\beslint\b/,
  /\bpylint\b/,
  /\bbiome\b/,
  /\bgolangci\b/,
  // сборка / запуск
  /\bmake\b(?!.*\bclean\b)/,
  /\bnpm\s+run\s+build\b/,
  /\bvite\s+build\b/,
  /\bnext\s+build\b/,
  /\bgo\s+build\b/,
  /\bcargo\s+build\b/,
  /\bdocker\s+compose\s+(build|up)\b/,
  /\bdocker\s+build\b/,
]

// Слабые проверки: ручной прогон файла/бинаря. Засчитывается только если перед ним
// была правка (спорный кейс: запуск может быть и не проверкой).
const WEAK_PATTERNS: RegExp[] = [
  /\bnode\s+\S+\.(?:[cm]?js|ts)\b/,
  /\bpython3?\s+\S+\.py\b/,
  /^\.\/\S+/,
]

// Явно не проверки (на случай ложных совпадений паттернов выше).
const NOT_VERIFY = /\bmake\s+clean\b/

const extra = (process.env.VERIFY_GATE_EXTRA_PATTERNS ?? "").split("|").filter(Boolean)
for (const fragment of extra) {
  try {
    VERIFY_PATTERNS.push(new RegExp(fragment, "i"))
  } catch (error) {
    console.error(`[verify-gate] плохой паттерн в VERIFY_GATE_EXTRA_PATTERNS: ${fragment}`, error)
  }
}

// --- Трекер активности (в памяти процесса) -----------------------------------

interface Event {
  seq: number
  kind: "edit" | "verify" | "weak"
  detail: string
}

interface SessionState {
  seq: number
  lastMutationSeq: number
  lastVerifySeq: number
  lastMutationDetail: string
  lastVerifyDetail: string
  /** Правка была позже последней (сильной) проверки — для слабых проверок. */
  pendingMutation: boolean
  events: Event[]
}

const states = new Map<string, SessionState>()

function stateOf(sessionID: string): SessionState {
  let state = states.get(sessionID)
  if (!state) {
    state = {
      seq: 0,
      lastMutationSeq: 0,
      lastVerifySeq: 0,
      lastMutationDetail: "",
      lastVerifyDetail: "",
      pendingMutation: false,
      events: [],
    }
    states.set(sessionID, state)
  }
  return state
}

function record(state: SessionState, kind: Event["kind"], detail: string): number {
  const seq = ++state.seq
  if (kind === "edit") {
    state.lastMutationSeq = seq
    state.lastMutationDetail = detail
    state.pendingMutation = true
  } else {
    state.lastVerifySeq = seq
    state.lastVerifyDetail = kind === "weak" ? `${detail} (слабая проверка)` : detail
    state.pendingMutation = false
  }
  state.events.push({ seq, kind, detail })
  if (state.events.length > 20) state.events.shift()
  return seq
}

const isMutationTool = (tool: string) => /edit|write|patch/i.test(tool)
const isShellTool = (tool: string) => /shell|bash/i.test(tool)

function commandOf(input: unknown): string {
  if (typeof input === "string") return input
  if (input && typeof input === "object") {
    const command = (input as Record<string, unknown>).command
    if (typeof command === "string") return command
    if (Array.isArray(command)) return command.map(String).join(" ")
  }
  return ""
}

/** Составные команды (&&, ||, ;, |) разбиваются на части, каждая проверяется отдельно. */
function isVerifyCommand(command: string): "strong" | "weak" | null {
  const parts = command.split(/\s*(?:&&|\|\||;|\|)\s*/).filter(Boolean)
  let weak = false
  for (const part of parts) {
    if (NOT_VERIFY.test(part)) continue
    if (VERIFY_PATTERNS.some((pattern) => pattern.test(part))) return "strong"
    if (WEAK_PATTERNS.some((pattern) => pattern.test(part))) weak = true
  }
  return weak ? "weak" : null
}

function inputPath(input: unknown): string {
  if (input && typeof input === "object") {
    const source = input as Record<string, unknown>
    for (const key of ["filePath", "path", "file"]) {
      if (typeof source[key] === "string") return source[key] as string
    }
  }
  return ""
}

const truncate = (text: string, max = 80) => (text.length > max ? `${text.slice(0, max)}…` : text)

// --- Плагин ------------------------------------------------------------------

const ok = (detail: string) => ({ content: `OK: ${detail}` })

const SYSTEM_REMINDER = `Завершение задачи всегда проходит через tool \`finish_check\` (плагин verify-gate): сначала реальная проверка (тесты/сборка/запуск), потом finish_check, потом отчёт пользователю.
Без успешной проверки после последней правки кода finish_check вернёт отказ.
Не вызывай finish_check для промежуточных ответов, вопросов пользователю и чтения кода.`

export default {
  id: "verify-gate",
  async setup(ctx: PluginContext) {
    // Пассивный трекинг мутаций. Никогда не бросает — сбой трекера не должен
    // ломать выполнение инструментов.
    await ctx.tool.hook("execute.before", (input) => {
      try {
        if (!isMutationTool(input.tool)) return
        const state = stateOf(input.sessionID)
        const detail = `${input.tool} ${truncate(inputPath(input.input))}`.trim()
        record(state, "edit", detail)
      } catch (error) {
        console.error("[verify-gate] сбой трекинга мутаций (fail-open):", error)
      }
    })

    // Пассивный трекинг успешных проверок: только shell/bash со статусом completed,
    // чья команда распознана как проверка.
    await ctx.tool.hook("execute.after", (input) => {
      try {
        if (!isShellTool(input.tool) || input.status !== "completed") return
        const command = commandOf(input.input)
        if (!command) return
        const verdict = isVerifyCommand(command)
        if (!verdict) return
        const state = stateOf(input.sessionID)
        // Слабая проверка (ручной прогон) засчитывается только после правки.
        if (verdict === "weak" && !state.pendingMutation) return
        record(state, verdict === "strong" ? "verify" : "weak", truncate(command.trim()))
      } catch (error) {
        console.error("[verify-gate] сбой трекинга проверок (fail-open):", error)
      }
    })

    // Инструмент-гейт.
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "finish_check",
        description:
          "Обязательный финальный гейт. Вызови перед любым сообщением о завершении задачи (готово/сделано/исправлено/задеплоено). Проверит, что после последней правки кода была выполнена успешная проверка. Без него отчёт о завершении не принимается.",
        input: {
          type: "object",
          properties: {
            summary: {
              type: "string",
              description: "Кратко: что сделано.",
            },
            no_check_reason: {
              type: "string",
              description:
                "Заполняй только если проверка объективно невозможна или не требуется (нет запускаемой среды и т.п.). Коротко и честно.",
            },
          },
          required: ["summary"],
          additionalProperties: false,
        },
        async execute(input, context) {
          try {
            const { summary = "", no_check_reason = "" } = input as {
              summary?: string
              no_check_reason?: string
            }
            if (process.env.VERIFY_GATE_OFF) {
              return ok("гейт отключён (VERIFY_GATE_OFF=1)")
            }
            // Read-only агенты не правят код — гейт им не нужен.
            if (/plan|explore/i.test(context.agent)) {
              return ok(`агент ${context.agent} только читает, проверка не требуется`)
            }
            const state = states.get(context.sessionID)
            const hasMutations = !!state && state.lastMutationSeq > 0

            // Уважение к no_check_reason: принять, но пометить и залогировать обход.
            if (no_check_reason.trim()) {
              console.error(
                `[verify-gate] завершение без проверки в сессии ${context.sessionID}: ${no_check_reason}`,
              )
              if (hasMutations && state.lastVerifySeq < state.lastMutationSeq) {
                return ok(`завершение без проверки (${truncate(no_check_reason, 120)})`)
              }
            }

            if (!hasMutations) {
              return ok("правок кода не было, проверка не требуется")
            }
            if (state.lastVerifySeq > state.lastMutationSeq) {
              return ok(
                `проверка подтверждена: ${state.lastVerifyDetail} (после правки: ${state.lastMutationDetail})`,
              )
            }

            // Гейт: правки были, проверки после них не было.
            throw new Tool.Error({
              message:
                `Отчёт о завершении отклонён: после последней правки (${state.lastMutationDetail}) не выполнялась проверка.\n` +
                `Прогони тесты/сборку/запуск (что подходит проекту: npm test / make / python -m pytest / go test и т.п.), затем вызови finish_check снова.\n` +
                `Если проверка действительно невозможна, вызови finish_check с аргументом no_check_reason (коротко и честно).`,
            })
          } catch (error) {
            // Намеренный отказ гейта — пробрасываем дальше.
            if (error instanceof Tool.Error) throw error
            // Любой сбой самого плагина — fail-open, не блокируем завершение.
            console.error("[verify-gate] внутренняя ошибка гейта (fail-open):", error)
            return ok("внутренняя ошибка гейта, проверка пропущена (fail-open)")
          }
        },
      })
    })

    // Подмешивание инструкции в system — без неё модель не будет вызывать finish_check.
    await ctx.session.hook("context", (input) => {
      try {
        input.system.push({ type: "text", text: SYSTEM_REMINDER })
      } catch (error) {
        console.error("[verify-gate] не удалось дописать system (fail-open):", error)
      }
    })
  },
} satisfies PluginDef
