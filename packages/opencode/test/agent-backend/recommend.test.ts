import { expect, test } from "bun:test"
import { recommendAcpCommand } from "@/agent-backend/recommend"

const kiroV3 = ["kiro-cli", "acp", "--agent-engine", "v3"]
const kiroLegacy = ["kiro-cli", "acp"]

test("prefers Kiro v3 when the installed CLI advertises session import", async () => {
  const seen: string[][] = []
  const result = await recommendAcpCommand("kiro", new AbortController().signal, async (_, command) => {
    seen.push(command)
    return { list: true, load: true }
  })
  expect(seen).toEqual([kiroV3])
  expect(result).toEqual({ command: kiroV3, list: true, load: true })
})

test("falls back on older Kiro and does not claim it supports import", async () => {
  const result = await recommendAcpCommand("kiro", new AbortController().signal, async (_, command) => {
    if (command.includes("v3")) throw new Error("unknown option")
    return { list: false, load: true }
  })
  expect(result).toEqual({ command: kiroLegacy, list: false, load: true })
})

test("checks the next candidate when the first handshake lacks a capability", async () => {
  const result = await recommendAcpCommand("droid", new AbortController().signal, async (_, command) => ({
    list: command.includes("acp"),
    load: true,
  }))
  expect(result).toEqual({ command: ["droid", "exec", "--output-format", "acp"], list: true, load: true })
})

test("returns no command when no candidate works", async () => {
  const result = await recommendAcpCommand("kiro", new AbortController().signal, async () => {
    throw new Error("CLI not installed")
  })
  expect(result).toEqual({ list: false, load: false })
})

test("does not try another candidate after a cancellation", async () => {
  const controller = new AbortController()
  const seen: string[][] = []
  await expect(
    recommendAcpCommand("kiro", controller.signal, async (_, command, signal) => {
      seen.push(command)
      controller.abort(new Error("cancelled"))
      signal.throwIfAborted()
      return { list: false, load: false }
    }),
  ).rejects.toThrow("cancelled")
  expect(seen).toEqual([kiroV3])
})
