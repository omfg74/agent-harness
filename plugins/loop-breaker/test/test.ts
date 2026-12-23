// Детерминированные тесты детекторов loop-breaker: без LLM, последовательности
// вызовов tools прогоняются через зарегистрированные хуки напрямую.
// Запуск: npm test (node --experimental-strip-types).

import assert from "node:assert"
import plugin from "../index.ts"

type HookFn = (input: any) => unknown

const hooks: Record<string, HookFn> = {}
const ctx = {
  location: { directory: "/tmp/loop-breaker-test" },
  tool: {
    hook: async (name: string, fn: HookFn) => {
      hooks[name] = fn
    },
    transform: async () => {},
  },
  session: { hook: async () => {} },
} as any

await (plugin as any).setup(ctx)
assert.ok(hooks["execute.before"], "execute.before не зарегистрирован")
assert.ok(hooks["execute.after"], "execute.after не зарегистрирован")

const before = hooks["execute.before"]!
const after = hooks["execute.after"]!

let seq = 0
/** Полный цикл вызова инструмента: before → after. Бросок before = блокировка. */
async function call(
  tool: string,
  input: unknown,
  opts: { status?: "completed" | "error"; error?: string; exit?: number; sid: string },
): Promise<void> {
  const n = ++seq
  const base = { tool, sessionID: opts.sid, agent: "build", messageID: `m${n}`, id: `c${n}`, input }
  await before(base)
  const status = opts.status ?? "completed"
  await after({
    ...base,
    status,
    result: { output: "boom: AssertionError 3ms", metadata: { exit: opts.exit ?? 0 } },
    error: opts.error != null ? new Error(opts.error) : undefined,
  })
}

/** Ожидаем, что вызов заблокирован с осмысленным текстом петли. */
async function expectBlocked(tool: string, input: unknown, opts: { sid: string; fragment?: string }) {
  await assert.rejects(
    async () => {
      await before({ tool, sessionID: opts.sid, agent: "build", messageID: `m${++seq}`, id: `c${++seq}`, input })
    },
    (error: unknown) => {
      const message = String((error as Error).message ?? error)
      assert.match(message, /ОБРЫВ ПЕТЛИ/)
      if (opts.fragment) assert.match(message, new RegExp(opts.fragment))
      return true
    },
  )
}

let groups = 0
const freshSid = () => `ses_group_${++groups}`

// --- 1. edit loop: две одинаковые правки прошли, третья заблокирована ----------
{
  const sid = freshSid()
  const edit = { filePath: "/f.txt", oldString: "A", newString: "B" }
  await call("edit", edit, { sid })
  await call("edit", edit, { sid })
  await expectBlocked("edit", edit, { sid, fragment: "2 раз" })
  // Заблокированный вызов не записывается: повтор снова блокируется.
  await expectBlocked("edit", edit, { sid })
  // Любой другой вызов проходит свободно.
  await call("write", { filePath: "/g.txt", content: "X" }, { sid })
}

// --- 2. edit loop: одна и та же падающая правка блокируется со второго раза ----
{
  const sid = freshSid()
  const edit = { filePath: "/h.txt", oldString: "C", newString: "D" }
  await call("edit", edit, { sid, status: "error", error: "oldString not found" })
  await expectBlocked("edit", edit, { sid, fragment: "1 раз" })
}

// --- 3. успех сбрасывает счётчик edit loop -------------------------------------
{
  const sid = freshSid()
  const edit = { filePath: "/r.txt", oldString: "A", newString: "B" }
  await call("edit", edit, { sid })
  await call("edit", edit, { sid })
  await call("bash", { command: "pytest tests/" }, { sid }) // успешная проверка — сброс
  await call("edit", edit, { sid }) // после сброса первые две разрешены
  await call("edit", edit, { sid })
  await expectBlocked("edit", edit, { sid })
}

// --- 4. ping-pong: A→B→A→B одного файла ----------------------------------------
{
  const sid = freshSid()
  const ab = { filePath: "/p.txt", oldString: "A", newString: "B" }
  const ba = { filePath: "/p.txt", oldString: "B", newString: "A" }
  await call("edit", ab, { sid })
  await call("edit", ba, { sid })
  await call("edit", ab, { sid })
  await expectBlocked("edit", ba, { sid })
}

// --- 5. shell loop: два падения с той же ошибкой, третий запуск заблокирован ----
{
  const sid = freshSid()
  const cmd = { command: "cd /tmp/opencode-abc123 && pytest -x" }
  const cmd2 = { command: "cd  /tmp/other-xyz   &&  pytest -x" } // та же после нормализации
  await call("bash", cmd, { sid, status: "error", error: "ModuleNotFoundError: No module named 'x'" })
  await call("bash", cmd2, { sid, status: "error", error: "ModuleNotFoundError: No module named 'x'" })
  await expectBlocked("bash", cmd, { sid, fragment: "pytest" })
}

// --- 6. shell loop: другая команда или другая ошибка — сброс --------------------
{
  const sid = freshSid()
  const cmd = { command: "pytest -x" }
  await call("bash", cmd, { sid, status: "error", error: "Error alpha" })
  await call("bash", { command: "ls -la" }, { sid, status: "error", error: "oops" }) // другая команда — сброс
  await call("bash", cmd, { sid, status: "error", error: "Error alpha" }) // разрешено (1 подряд)
  await call("bash", cmd, { sid, status: "error", error: "Error beta" }) // сигнатура другая — не блокируем
}

// --- 7. intervening-мутация: правка→падение→правка→падение — не петля -----------
{
  const sid = freshSid()
  const cmd = { command: "pytest tests/test_x.py" }
  const edit = { filePath: "/t.py", oldString: "1", newString: "2" }
  await call("bash", cmd, { sid, status: "error", error: "AssertionError" })
  await call("edit", edit, { sid }) // мутация разрывает накопление
  await call("bash", cmd, { sid, status: "error", error: "AssertionError" })
  await call("bash", cmd, { sid, status: "error", error: "AssertionError" }) // 2 подряд — разрешено
  await expectBlocked("bash", cmd, { sid }) // 3-й запуск без мутаций — блокировка
}

// --- 8. flaky retry: падение → успех → снова падение — блокировки нет ----------
{
  const sid = freshSid()
  const cmd = { command: "make test" }
  await call("bash", cmd, { sid, status: "error", error: "network timeout" })
  await call("bash", cmd, { sid }) // успех — сброс
  await call("bash", cmd, { sid, status: "error", error: "network timeout" }) // один подряд — разрешено
}

// --- 9. ненулевой код выхода в completed-результате — тоже провал ---------------
{
  const sid = freshSid()
  const cmd = { command: "go vet ./..." }
  await call("bash", cmd, { sid, exit: 1 })
  await call("bash", cmd, { sid, exit: 1 })
  await expectBlocked("bash", cmd, { sid })
}

// --- 10. burst: разные правки остаются разрешены -------------------------------
{
  const sid = freshSid()
  for (let i = 0; i < 10; i++) {
    await call("write", { filePath: "/w.txt", content: `content ${i}` }, { sid })
  }
}

// --- 11. чтения и прочие инструменты не трекаются и не блокируются ---------------
{
  const sid = freshSid()
  for (let i = 0; i < 12; i++) {
    await call("read", { filePath: "/f.txt" }, { sid })
    await call("grep", { pattern: "x" }, { sid })
  }
  // И finish_check не блокируется.
  await call("finish_check", { summary: "готово" }, { sid })
}

// --- 12. одинаковые команды в разных пакетах — не повторы ----------------------
{
  const sid = freshSid()
  for (const workdir of ["/repo/a", "/repo/b", "/repo/c"]) {
    await call("shell", { command: "npm test", workdir }, { sid, exit: 1 })
  }
  const input = { command: "npm test", workdir: "/repo/c" }
  await call("shell", input, { sid, exit: 1 })
  await expectBlocked("shell", input, { sid })
}

console.log("OK: все проверки детекторов прошли")
