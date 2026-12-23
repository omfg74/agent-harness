import assert from "node:assert/strict"
import { test } from "node:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { Result, ToolContext, ToolEditor } from "@opencode/plugin/promise/tool"
import plugin from "../index.ts"

const hooks = new Map<string, (event: unknown) => unknown>()
type Finish = (input: { summary: string; no_check_reason: string }, context: ToolContext) => Promise<Result>
let finish: Finish
function hook(name: string, fn: (event: unknown) => unknown) {
  hooks.set(name, fn)
}
await plugin.setup({
  location: { directory: "/repo" },
  tool: {
    hook,
    transform: (fn: (editor: ToolEditor) => void) => {
      fn({ add(tool: { execute: Finish }) { finish = tool.execute } } as unknown as ToolEditor)
    },
  },
  session: { hook },
} as unknown as Context)

let count = 0
function session() {
  const sessionID = `session-${++count}`
  const base = { sessionID, agent: "build" }
  const finishCheck = (input = { summary: "changed", no_check_reason: "" }) =>
    finish(input, base as unknown as ToolContext)
  const start = (tool: string, input: unknown) => {
    const event = { ...base, id: `call-${++count}`, tool, input }
    hooks.get("execute.before")!(event)
    return (metadata = {}, status = "completed") =>
      hooks.get("execute.after")!({ ...event, status, result: { metadata } })
  }
  const edit = (status = "completed") => start("edit", { filePath: "src.ts" })({}, status)
  const check = (command: string, metadata: object) => start("shell", { command })(metadata)
  const system = () => {
    const system: Array<{ text: string }> = []
    hooks.get("context")!({ sessionID, system })
    return system
  }
  return { edit, check, start, finishCheck, system }
}

test("failed, unknown and background shell results don't prove verification", async () => {
  const s = session()
  s.edit()
  for (const metadata of [{ exit: 1 }, {}, { exit: 0, background: true }]) {
    s.check("npm test", metadata)
    await assert.rejects(() => s.finishCheck())
  }
  s.check("npm test", { exit: 0 })
  assert.match(String((await s.finishCheck()).content), /verified/)
  s.edit()
  await assert.rejects(() => s.finishCheck())
})

test("benign non-test commands and interrupted checks don't count", async () => {
  const s = session()
  s.edit()
  s.check("printf '%s\\n' 'npm test'", { exit: 0 })
  await assert.rejects(() => s.finishCheck())
  s.start("shell", { command: "npm test" })({ exit: 0 }, "error")
  await assert.rejects(() => s.finishCheck())
  assert.match(String((await s.finishCheck({ summary: "changed", no_check_reason: "offline" })).content), /skipped/)
})

test("a failed edit isn't a mutation; a check overlapping a successful edit is stale", async () => {
  const s = session()
  s.edit("error")
  assert.match(String((await s.finishCheck()).content), /not_required/)
  s.edit()
  const complete = s.start("shell", { command: "make verify" })
  s.edit()
  complete({ exit: 0 })
  await assert.rejects(() => s.finishCheck())
  s.check("make verify", { exit: 0 })
  assert.match(String((await s.finishCheck()).content), /verified/)
})

test("the system reminder is limited to unreported edits", async () => {
  const s = session()
  assert.equal(s.system().length, 0)
  s.edit()
  assert.equal(s.system().length, 1)
  s.check("make verify", { exit: 0 })
  assert.match(s.system()[0]!.text, /finish_check/)
  await s.finishCheck()
  assert.equal(s.system().length, 0)
})
