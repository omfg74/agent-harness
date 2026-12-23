// loop-breaker — плагин OpenCode: обрыв мёртвых петель агента (doom loops).
//
// Проблема: агент раз за разом вносит ту же правку в тот же файл или запускает ту же
// падающую команду, жжёт токены и бюджет, а задача не двигается. Харнес сам замечает
// петлю, обрывает её и заставляет модель сменить план. Работает на уровне каркаса,
// «благоразумие» модели не используется.
//
// Как работает:
// 1. Хук execute.after пассивно копит в памяти (Map по sessionID) скользящее окно
//    последних вызовов мутаторов (edit/write/patch) и shell: файл, хэши аргументов
//    правки, хэш нормализованной команды, статус, сигнатура ошибки.
// 2. Хук execute.before перед каждым мутатором/shell проверяет детекторами:
//    «если этот вызов выполнить, получится ли петля?» Да → Tool.Error, вызов
//    инструмента блокируется, текст ошибки виден модели.
// 3. Детекторы:
//    - edit loop: та же правка (файл + hash(oldString)) уже повторялась в окне;
//      особый случай — та же правка каждый раз падает, порог снижен до 1;
//    - ping-pong: чередование двух взаимоисключающих правок A→B→A→B одного файла;
//    - shell loop: та же нормализованная команда падала N раз подряд с той же
//      сигнатурой ошибки, без intervening-мутаций (правка→проверка — не петля);
//    - burst: шторм мутаций за 2 минуты без единой успешной команды между ними.
// 4. Блокируются только продолжения петли: любой другой вызов (другая команда,
//    другой файл, чтение, вопрос пользователю) проходит свободно.
//
// Ограничения:
// - Состояние только в памяти процесса: перезапуск OpenCode обнуляет окно — это
//   нормально, детекторы просто начнут копить события заново.
// - Чтения (read/grep/glob), вопросы, finish_check и первые попытки любых действий
//   не блокируются никогда. Аргументы инструментов не подменяются.
// - Аварийный обход: env LOOP_BREAKER_OFF=1 → плагин полностью пассивен.
// - Вся логика хуков в try/catch: внутренний сбой — fail-open (проверка пропускается)
//   с логом в stderr. Плагин никогда не должен ломать сессию случайно.
// - В лог (stderr) пишутся только сами блокировки, близкие к порогу срабатывания — нет.

import { createHash } from "node:crypto"
import { Tool } from "./schema.ts"
import type { Context as PluginContext, Plugin as PluginDef } from "@opencode/plugin/promise/plugin"

// --- Пороги (все настраиваемые величины — здесь) -----------------------------

/** Размер скользящего окна вызовов на сессию (FIFO). */
const WINDOW_SIZE = 30
/** Сколько раз та же правка должна уже встретиться в окне, чтобы третья была заблокирована. */
const EDIT_LOOP_THRESHOLD = 2
/** Сколько раз та же команда должна уже упасть с той же ошибкой, чтобы следующий запуск был заблокирован. */
const SHELL_LOOP_THRESHOLD = 2
/** Минимальная длина чередования правок A→B→A→B для ping-pong. */
const PING_PONG_LENGTH = 4
/** Шторм: столько мутаций за окно времени без успешной команды — следующий мутатор блокируется. */
const BURST_THRESHOLD = 8
/** Окно шторма. */
const BURST_WINDOW_MS = 2 * 60 * 1000
/** Сколько символов ошибки берётся для сигнатуры. */
const ERR_SIG_CHARS = 200

// --- Хэши и нормализация ------------------------------------------------------

const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16)

/** Нормализация команды: trim, схлопывание пробелов, отсечение временных путей со случайными именами. */
function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ").replace(/\/tmp\/[\w.-]+/g, "/tmp/*")
}

/** Сигнатура ошибки: первые ~200 символов, буквы/цифры, цифры строк/таймингов обезличены. */
function errorSignature(text: string): string {
  const norm = text
    .slice(0, ERR_SIG_CHARS)
    .toLowerCase()
    .replace(/\d+/g, "#")
    .replace(/[^a-zа-яё#]/g, "")
  return sha(norm)
}

const truncate = (text: string, max = 80) => (text.length > max ? `${text.slice(0, max)}…` : text)

const isMutationTool = (tool: string) => /edit|write|patch/i.test(tool)
const isShellTool = (tool: string) => /shell|bash/i.test(tool)

function inputPath(input: unknown): string {
  if (input && typeof input === "object") {
    const source = input as Record<string, unknown>
    for (const key of ["filePath", "path", "file"]) {
      if (typeof source[key] === "string") return source[key] as string
    }
  }
  return ""
}

function inputString(input: unknown, key: string): string {
  if (input && typeof input === "object") {
    const value = (input as Record<string, unknown>)[key]
    if (typeof value === "string") return value
  }
  return ""
}

/** Достаёт текст результата (для сигнатуры ошибки при ненулевом коде выхода). */
function resultText(result: unknown): string {
  if (!result || typeof result !== "object") return ""
  const source = result as Record<string, unknown>
  if (typeof source.output === "string") return source.output
  const content = source.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" ? String((part as { text?: string }).text ?? "") : ""))
      .join("\n")
  }
  return ""
}

// --- Записи окна --------------------------------------------------------------

interface MutationRec {
  kind: "mutation"
  tool: string
  file: string
  /** edit: hash(oldString); write/patch: "". */
  hashOld: string
  /** edit: hash(newString); write: hash(content); patch: hash(json(args)). */
  hashNew: string
  /** Полная сигнатура вызова: tool + файл + хэши аргументов. */
  key: string
  ts: number
  status: "completed" | "error"
}

interface ShellRec {
  kind: "shell"
  tool: string
  /** hash(нормализованной команды). */
  cmdHash: string
  desc: string
  ts: number
  status: "completed" | "error"
  /** hash(нормализованной ошибки), "" для успешных. */
  errSig: string
}

type Rec = MutationRec | ShellRec

interface SessionState {
  records: Rec[]
}

const states = new Map<string, SessionState>()

function stateOf(sessionID: string): SessionState {
  let state = states.get(sessionID)
  if (!state) {
    state = { records: [] }
    states.set(sessionID, state)
  }
  return state
}

function push(state: SessionState, rec: Rec): void {
  state.records.push(rec)
  if (state.records.length > WINDOW_SIZE) state.records.shift()
}

/** Разбор вызова мутатора в запись (без статуса — он появится в execute.after). */
function mutationRec(tool: string, input: unknown): MutationRec | null {
  const file = inputPath(input)
  let hashOld = ""
  let hashNew = ""
  if (/^edit$/i.test(tool)) {
    hashOld = sha(inputString(input, "oldString"))
    hashNew = sha(inputString(input, "newString"))
  } else if (/^write$/i.test(tool)) {
    hashNew = sha(inputString(input, "content"))
  } else {
    hashNew = sha(JSON.stringify(input ?? null))
  }
  if (!file && !hashOld && !hashNew) return null
  return {
    kind: "mutation",
    tool,
    file,
    hashOld,
    hashNew,
    key: `${tool}|${file}|${hashOld}|${hashNew}`,
    ts: 0,
    status: "completed",
  }
}

/** Разбор вызова shell в запись (без статуса/ошибки — они появятся в execute.after). */
function shellRec(input: unknown): { cmdHash: string; desc: string } | null {
  let command = ""
  if (typeof input === "string") command = input
  else if (input && typeof input === "object") {
    const raw = (input as Record<string, unknown>).command
    if (typeof raw === "string") command = raw
    else if (Array.isArray(raw)) command = raw.map(String).join(" ")
  }
  if (!command) return null
  const normalized = normalizeCommand(command)
  return { cmdHash: sha(normalized), desc: truncate(normalized, 60) }
}

/** Определяет, было ли выполнение shell провалом, и возвращает сигнатуру ошибки. */
function shellFailure(status: "completed" | "error", result: unknown, error: unknown): string | null {
  if (status === "error") {
    const message = error instanceof Error ? error.message : String(error ?? "")
    return errorSignature(message)
  }
  // completed, но с ненулевым кодом выхода в метаданных — тоже провал.
  if (result && typeof result === "object") {
    const meta = (result as Record<string, unknown>).metadata
    if (meta && typeof meta === "object") {
      const source = meta as Record<string, unknown>
      const exit = source.exit ?? source.exitCode ?? source.code
      if (typeof exit === "number" && exit !== 0) {
        return errorSignature(resultText(result))
      }
    }
  }
  return null
}

// --- Детекторы ----------------------------------------------------------------

interface Hit {
  /** Сколько повторов уже накоплено. */
  count: number
  /** Сводка для текста ошибки. */
  subject: string
  /** Статусы последних попыток. */
  statuses: string
}

/**
 * Детектор 1: та же правка. Считаем идентичные вызовы назад по окну, останавливаясь
 * на сбросе: успешная команда, успешное применение этой же правки или другая правка.
 */
function detectEditLoop(state: SessionState, pending: MutationRec): Hit | null {
  let same = 0
  let errors = 0
  const statuses: string[] = []
  const records = state.records
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i]
    if (rec.kind === "shell") {
      if (rec.status === "completed") break // успешная проверка — цикл правка→проверка, не петля
      continue // падавшая команда не мешает повтору правки
    }
    if (rec.key !== pending.key) break // другая правка/файл — смена действия, счётчик сброшен
    same++
    statuses.unshift(rec.status)
    if (rec.status === "error") errors++
  }
  const failing = same > 0 && errors === same
  if (same >= EDIT_LOOP_THRESHOLD || (failing && same >= 1)) {
    return {
      count: same,
      subject: `${pending.tool} ${pending.file || "(без файла)"}`,
      statuses: statuses.join(", "),
    }
  }
  return null
}

/** Детектор 2: ping-pong, чередование двух правок одного файла A→B→A→B (длина ≥ PING_PONG_LENGTH). */
function detectPingPong(state: SessionState, pending: MutationRec): Hit | null {
  if (!pending.hashOld || !pending.hashNew || pending.hashOld === pending.hashNew) return null
  const records = state.records
  // Отрезаем всё до последнего сброса: успешная команда или мутация другого файла.
  let start = 0
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i]
    const reset =
      rec.kind === "shell" && rec.status === "completed"
        ? true
        : rec.kind === "mutation" && rec.status === "completed" && rec.file !== pending.file
    if (reset) {
      start = i + 1
      break
    }
  }
  const chain: Array<{ old: string; new: string }> = []
  for (let i = start; i < records.length; i++) {
    const rec = records[i]
    // В цепочку применённых состояний входят только реально применившиеся правки файла.
    if (rec.kind === "mutation" && rec.file === pending.file && rec.status === "completed" && rec.hashOld && rec.hashNew) {
      chain.push({ old: rec.hashOld, new: rec.hashNew })
    }
  }
  chain.push({ old: pending.hashOld, new: pending.hashNew })
  if (chain.length < PING_PONG_LENGTH) return null
  const last = chain.slice(-PING_PONG_LENGTH)
  for (let i = 0; i < last.length - 1; i++) {
    if (last[i].new !== last[i + 1].old || last[i].old !== last[i + 1].new) return null
  }
  return {
    count: PING_PONG_LENGTH - 1,
    subject: `${pending.tool} ${pending.file || "(без файла)"}: правки A→B→A→B`,
    statuses: "чередование двух взаимоисключающих правок",
  }
}

/** Детектор 3: та же команда падала ≥ SHELL_LOOP_THRESHOLD раз подряд с той же ошибкой, без intervening-мутаций. */
function detectShellLoop(state: SessionState, pending: { cmdHash: string; desc: string }): Hit | null {
  let fails = 0
  let sig = ""
  const records = state.records
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i]
    if (rec.kind === "mutation") break // между запусками была мутация — цикл правка→проверка, не петля
    if (rec.cmdHash !== pending.cmdHash) break // другая команда — сброс
    if (rec.status === "completed") break // успех — сброс (флаки-ретрай разрешён)
    if (!sig) sig = rec.errSig
    else if (sig !== rec.errSig) return null // ошибка меняется — не чистый повтор
    fails++
  }
  if (fails >= SHELL_LOOP_THRESHOLD) {
    return { count: fails, subject: `bash ${pending.desc}`, statuses: Array.from({ length: fails }, () => "error").join(", ") }
  }
  return null
}

/** Детектор 4: шторм мутаций за BURST_WINDOW_MS без единой успешной команды между ними. */
function detectBurst(state: SessionState): Hit | null {
  const cutoff = Date.now() - BURST_WINDOW_MS
  let count = 0
  const records = state.records
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i]
    if (rec.ts < cutoff) break
    if (rec.kind === "shell" && rec.status === "completed") break // была успешная команда
    if (rec.kind === "mutation") count++
  }
  if (count > BURST_THRESHOLD) {
    return { count, subject: `${count} мутаций подряд за ${BURST_WINDOW_MS / 1000} с без успешной команды`, statuses: "успешного verify между ними не было" }
  }
  return null
}

// --- Блокировка ----------------------------------------------------------------

function blockError(detector: string, hit: Hit): Tool.Error {
  return new Tool.Error({
    message:
      `ОБРЫВ ПЕТЛИ (doom loop): это действие уже выполнялось ${hit.count} раз с тем же результатом ` +
      `(${hit.subject}; статусы последних попыток: ${hit.statuses}; детектор ${detector}).\n` +
      `Запрещено повторять то же действие. Смени план: ` +
      `1) сформулируй новую гипотезу, почему предыдущий подход не сработал; ` +
      `2) опиши её в одну строку; ` +
      `3) предложи другой подход (другой файл, другой инструмент, другая точка входа) ` +
      `или обратись к пользователю, если идей нет.`,
  })
}

// --- Плагин ---------------------------------------------------------------------

export default {
  id: "loop-breaker",
  async setup(ctx: PluginContext) {
    // Полный аварийный обход: env LOOP_BREAKER_OFF=1 → хуки не регистрируются вовсе.
    if (process.env.LOOP_BREAKER_OFF) return

    // Обрыв петли: выполняется ДО вызова инструмента, бросок Tool.Error блокирует вызов.
    await ctx.tool.hook("execute.before", (input) => {
      try {
        const state = stateOf(input.sessionID)
        if (isMutationTool(input.tool)) {
          const pending = mutationRec(input.tool, input.input)
          if (!pending) return
          let detector = "edit-loop"
          let hit = detectEditLoop(state, pending)
          if (!hit) {
            detector = "ping-pong"
            hit = detectPingPong(state, pending)
          }
          if (!hit) {
            detector = "burst"
            hit = detectBurst(state)
          }
          if (hit) {
            console.error(
              `[loop-breaker] session ${input.sessionID}: заблокирован ${input.tool} ${truncate(pending.file || "(без файла)", 60)}, детектор ${detector}, повтор №${hit.count + 1}`,
            )
            throw blockError(detector, hit)
          }
        } else if (isShellTool(input.tool)) {
          const pending = shellRec(input.input)
          if (!pending) return
          const hit = detectShellLoop(state, pending)
          if (hit) {
            console.error(
              `[loop-breaker] session ${input.sessionID}: заблокирован ${input.tool} ${pending.desc}, детектор shell-loop, повтор №${hit.count + 1}`,
            )
            throw blockError("shell-loop", hit)
          }
        }
      } catch (error) {
        if (error instanceof Tool.Error) throw error // намеренная блокировка — пробрасываем
        console.error("[loop-breaker] сбой детектора (fail-open):", error)
      }
    })

    // Пассивный трекинг результатов: пополняет окно статусами и сигнатурами ошибок.
    await ctx.tool.hook("execute.after", (input) => {
      try {
        const state = stateOf(input.sessionID)
        if (isMutationTool(input.tool)) {
          const rec = mutationRec(input.tool, input.input)
          if (!rec) return
          rec.ts = Date.now()
          rec.status = input.status === "error" ? "error" : "completed"
          push(state, rec)
        } else if (isShellTool(input.tool)) {
          const rec = shellRec(input.input)
          if (!rec) return
          const failSig =
            input.status === "error"
              ? shellFailure("error", null, input.error)
              : shellFailure("completed", input.result, null)
          push(state, {
            kind: "shell",
            tool: input.tool,
            cmdHash: rec.cmdHash,
            desc: rec.desc,
            ts: Date.now(),
            status: failSig ? "error" : "completed",
            errSig: failSig ?? "",
          })
        }
      } catch (error) {
        console.error("[loop-breaker] сбой трекинга (fail-open):", error)
      }
    })
  },
} satisfies PluginDef
