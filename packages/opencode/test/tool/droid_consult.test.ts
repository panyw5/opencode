import { expect, test } from "bun:test"
import { chmod } from "node:fs/promises"
import path from "node:path"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { MessageID, SessionID } from "@/session/schema"
import { Effect, Layer, Schema } from "effect"
import { buildDroidExecArgs, buildDroidResumeArgs, DroidConsultTool, Parameters } from "@/tool/droid_consult"
import { frameConsult } from "@/tool/consult-permission"
import { Truncate } from "@/tool/truncate"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(Agent.defaultLayer, CrossSpawnSpawner.defaultLayer, Truncate.defaultLayer))
const processTest = process.platform === "win32" ? it.instance.skip : it.instance

test("Droid consult accepts only the supported permission modes", () => {
  const decode = Schema.decodeUnknownSync(Parameters)
  expect(decode({ prompt: "Review" }).permission_mode).toBeUndefined()
  expect(decode({ prompt: "Review", permission_mode: "read-only" }).permission_mode).toBe("read-only")
  expect(decode({ prompt: "Edit", permission_mode: "workspace-write" }).permission_mode).toBe("workspace-write")
  expect(() => decode({ prompt: "Edit", permission_mode: "auto:high" })).toThrow()
})

test.each([undefined, "read-only", "workspace-write"] as const)(
  "Droid uses restricted tool access on launch and resume with mode %s",
  (mode) => {
    const input = { prompt: "Review the README", mode, model: " model ", workingDirectory: "/workspace" }
    const options = ["exec", "--output-format", "stream-json", "--cwd", "/workspace"]
    if (mode === "workspace-write") options.push("--auto", "low")
    else options.push("--only-tools", "Read,Grep,Glob,LS")
    expect(buildDroidExecArgs(input)).toEqual([
      ...options,
      "--model",
      "model",
      frameConsult(input.prompt, mode ?? "read-only"),
    ])
    expect(buildDroidResumeArgs({ ...input, sessionId: "droid-session", prompt: "Follow-up" })).toEqual([
      ...options,
      "--session-id",
      "droid-session",
      "--model",
      "model",
      frameConsult("Follow-up", mode ?? "read-only"),
    ])
  },
)

for (const [mode, enforcement, permissions] of [
  ["read-only", "tools", ["droid_consult"]],
  ["workspace-write", "prompt", ["droid_consult", "external_consult_write"]],
] as const) {
  processTest(`Droid reports ${enforcement} enforcement for ${mode}`, () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const binaryPath = path.join(directory, "droid-fixture")
      yield* Effect.promise(async () => {
        await Bun.write(
          binaryPath,
          `#!/bin/sh
printf '%s\\n' '{"type":"result","subtype":"success","result":"Fixture reply"}'
`,
        )
        await chmod(binaryPath, 0o700)
      })
      const def = yield* DroidConsultTool.pipe(
        Effect.provide(
          Layer.mock(Config.Service, {
            get: () => Effect.succeed({ external_agents: { droid: { enabled: true, binaryPath } } }),
          }),
        ),
      )
      const tool = yield* def.init()
      const approvals: Array<[string, unknown]> = []
      const published: unknown[] = []
      const result = yield* tool.execute(
        { prompt: "Consultation request", permission_mode: mode },
        {
          sessionID: SessionID.make("ses_droid_consult"),
          messageID: MessageID.make("msg_droid_consult"),
          agent: "build",
          messages: [],
          abort: AbortSignal.timeout(5_000),
          ask: (request) => Effect.sync(() => void approvals.push([request.permission, request.metadata.enforcement])),
          metadata: (update) => Effect.sync(() => void published.push(update.metadata?.enforcement)),
        },
      )
      expect(approvals).toEqual(permissions.map((permission) => [permission, enforcement]))
      expect(published.length).toBeGreaterThan(0)
      expect([...new Set(published)]).toEqual([enforcement])
      expect(result.metadata.enforcement).toBe(enforcement)
      expect(result.output).toContain(`enforcement: ${enforcement}\n`)
    }),
  )
}
