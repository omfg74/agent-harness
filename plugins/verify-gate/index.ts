import { Tool } from "@opencode/schema/tool"
import type { Context, Plugin } from "@opencode/plugin/promise/plugin"
import type { ToolHooks } from "@opencode/plugin/promise/tool"
import { isMutationTool, isShellTool, shellExit, shellInput } from "../../lib/tool-events.ts"

const checks = [
  /^(?:pytest|(?:python3?|uv run python) -m pytest|uv run pytest)(?:\s|$)/,
  /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|lint|check|typecheck)(?::[\w-]+)?(?:\s|$)/,
  /^(?:(?:npx|pnpm exec)\s+)?(?:vitest|jest|tsc|ruff check|eslint|mypy)(?:\s|$)/,
  /^(?:go test|go build|cargo test|cargo build|(?:\.\/)?mvnw? test|(?:\.\/)?gradlew? test|dotnet test)(?:\s|$)/,
  /^make\s+(?:test|check|verify|build|lint)(?:\s|$)/,
  /^docker\s+(?:compose\s+)?build(?:\s|$)/,
]

function isCheck(command: string, extra: RegExp[]) {
  // Use one foreground command. Run it in the tool's workdir rather than chaining cd.
  return !/[;&|<>\r\n`$]/.test(command) &&
    !/(?:^|\s)--?(?:help|version|watch)(?:[=\s]|$)/.test(command) &&
    [...checks, ...extra].some((check) => check.test(command))
}

interface Session {
  revision: number
  verified?: { revision: number; command: string }
  reported?: boolean
}

function fail(message: string): never {
  throw new Tool.Error({ message })
}

export default {
  id: "verify-gate",
  async setup(ctx: Context) {
    if (process.env.VERIFY_GATE_OFF === "1") return
    const sessions = new Map<string, Session>()
    const started = new Map<string, number>()
    const extra = (process.env.VERIFY_GATE_EXTRA_PATTERNS ?? "").split("|").filter(Boolean).flatMap((fragment) => {
      try {
        return [new RegExp(`^(?:${fragment})`, "i")]
      } catch {
        console.error("[verify-gate] Некорректный шаблон дополнительной проверки:", fragment)
        return []
      }
    })
    const directory = ctx.location?.directory ?? process.cwd()
    const key = (event: ToolHooks["execute.before"]) => `${event.sessionID}:${event.id}`

    await ctx.tool.hook("execute.before", (event) => {
      const state = sessions.get(event.sessionID)
      if (!state || !isShellTool(event.tool)) return
      if (!isCheck(shellInput(event.input, directory).command, extra)) return
      // Bound unfinished calls even if a cancellation never delivers execute.after.
      if (started.size >= 256) {
        const oldest = started.keys().next()
        if (!oldest.done) started.delete(oldest.value)
      }
      started.set(key(event), state.revision)
    })

    await ctx.tool.hook("execute.after", (event) => {
      if (isMutationTool(event.tool) && event.status === "completed") {
        const previous = sessions.get(event.sessionID)
        sessions.set(event.sessionID, { revision: (previous?.revision ?? 0) + 1 })
        return
      }
      if (!isShellTool(event.tool)) return
      const call = key(event)
      const revision = started.get(call)
      started.delete(call)
      const state = sessions.get(event.sessionID)
      if (!state || revision !== state.revision || event.status !== "completed" || shellExit(event.result) !== 0) return
      const { command, workdir } = shellInput(event.input, directory)
      state.verified = { revision, command: `${command.slice(0, 100)} (${workdir})` }
    })

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "finish_check",
        description: "Проверяет, был ли успешный прогон после последней правки. Пропущенная проверка отмечается отдельно.",
        input: {
          type: "object",
          properties: {
            summary: { type: "string", description: "Что изменилось." },
            no_check_reason: { type: "string", description: "Почему проверка невозможна или не нужна." },
          },
          required: ["summary"],
          additionalProperties: false,
        },
        async execute(input, context) {
          const state = sessions.get(context.sessionID)
          if (!state) return { content: "status=not_required: инструментальных правок не было" }
          if (state.verified?.revision === state.revision) {
            state.reported = true
            return { content: `status=verified: ${state.verified.command}` }
          }
          const { no_check_reason } = input as { no_check_reason?: string }
          if (no_check_reason?.trim()) {
            state.reported = true
            return { content: `status=skipped: ${no_check_reason.trim().slice(0, 200)}` }
          }
          return fail("Свежей успешной проверки нет. Запусти проверку отдельной foreground-командой или укажи no_check_reason.")
        },
      })
    })

    await ctx.session.hook("context", (input) => {
      const state = sessions.get(input.sessionID)
      if (!state || state.reported) return
      const text = state.revision === state.verified?.revision
        ? "Перед отчётом вызови finish_check."
        : "Перед отчётом: свежая проверка и finish_check либо причина пропуска."
      input.system.push({ type: "text", text })
    })
  },
} satisfies Plugin
