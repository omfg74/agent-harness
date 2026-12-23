import { resolve } from "node:path"

export const isMutationTool = (tool: string) => /^(edit|write|patch|apply_patch)$/.test(tool)
export const isShellTool = (tool: string) => /^(shell|bash)$/.test(tool)

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? Reflect.get(value, key) : undefined
}

export function shellInput(input: unknown, directory: string) {
  const command = typeof input === "string" ? input : field(input, "command")
  const workdir = field(input, "workdir") ?? field(input, "cwd")
  return {
    command: typeof command === "string" ? command.trim() : "",
    workdir: typeof workdir === "string" ? resolve(directory, workdir) : directory,
  }
}

export function shellExit(result: unknown): number | undefined {
  const metadata = field(result, "metadata")
  if (field(metadata, "background") === true || typeof field(metadata, "jobID") === "string") {
    return undefined
  }
  const exit = field(metadata, "exit") ?? field(metadata, "exitCode") ?? field(metadata, "code")
  return typeof exit === "number" && Number.isInteger(exit) ? exit : undefined
}
