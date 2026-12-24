// Проверка аварийного обхода: LOOP_BREAKER_OFF=1 → плагин полностью пассивен.
// Node test runner запускает этот файл в отдельном процессе.

import assert from "node:assert"
import plugin from "../index.ts"

process.env.LOOP_BREAKER_OFF = "1"
const hooks: Record<string, (input: any) => unknown> = {}
await (plugin as any).setup({
  location: { directory: "/tmp/loop-breaker-test" },
  tool: {
    hook: async (name: string, fn: (input: any) => unknown) => {
      hooks[name] = fn
    },
    transform: async () => {},
  },
  session: { hook: async () => {} },
} as any)

assert.equal(hooks["execute.before"], undefined, "хуки не должны регистрироваться при LOOP_BREAKER_OFF=1")
assert.equal(hooks["execute.after"], undefined, "хуки не должны регистрироваться при LOOP_BREAKER_OFF=1")
console.log("OK: LOOP_BREAKER_OFF=1 — плагин пассивен")
