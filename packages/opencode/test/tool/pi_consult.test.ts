import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { MessageID, SessionID } from "@/session/schema"
import {
  advisorInterventionSnapshot,
  finishAdvisorIntervention,
  sendAdvisorIntervention,
  startAdvisorIntervention,
} from "@/tool/advisor-intervention"
import { buildPiArgs, Parameters, PiConsultTool } from "@/tool/pi_consult"
import { Truncate } from "@/tool/truncate"
import { Effect, Layer, Schema } from "effect"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(Agent.defaultLayer, Truncate.defaultLayer))

describe("Pi consult configuration", () => {
  test("selects only read tools, disables executable resources, and keeps model as one argv token", () => {
    const model = "fixture/model with spaces"
    const args = buildPiArgs(model)
    expect(args.slice(-2)).toEqual(["--model", model])
    expect(args).toContain("read,grep,find,ls")
    for (const flag of [
      "--no-session",
      "--no-extensions",
      "--no-mcp",
      "--no-approve",
      "--no-skills",
      "--no-prompt-templates",
    ])
      expect(args).toContain(flag)
    expect(buildPiArgs()).not.toContain("--model")
  })

  test("workspace write enables file editing with shell and executable resources excluded", () => {
    const args = buildPiArgs(undefined, "workspace-write")
    expect(args[args.indexOf("--tools") + 1]).toBe("read,grep,find,ls,edit,write")
    expect(args).toContain("--no-extensions")
    expect(args).toContain("--no-mcp")
    expect(args).toContain("--no-approve")
  })

  test("validates the tool parameters", () => {
    const decode = Schema.decodeUnknownSync(Parameters)
    expect(decode({ prompt: "Review this" })).toEqual({ prompt: "Review this" })
    expect(decode({ prompt: "Edit a file", permission_mode: "workspace-write" }).permission_mode).toBe(
      "workspace-write",
    )
    expect(() => decode({ prompt: "Review", permission_mode: "danger-full-access" })).toThrow()
    expect(() => decode({})).toThrow()
    expect(() => decode({ prompt: "Review", timeout_ms: "1000" })).toThrow()
    expect(() => decode({ prompt: "Review", model: 123 })).toThrow()
  })

  test("persists Pi executable, config home, enable state and tool permission through backend config", () => {
    const input = {
      pi: { enabled: true, binaryPath: "/custom/pi", configHome: "/custom/pi-home" },
      permission: { pi_consult: "ask" },
    }
    expect(Schema.decodeUnknownSync(Config.Info)(input)).toMatchObject(input)
    expect(() => Schema.decodeUnknownSync(Config.Info)({ pi: { enabled: "yes" } })).toThrow()
  })
})

for (const [mode, tools, instruction] of [
  ["read-only", "read,grep,find,ls", "Read-only: Do not modify files."],
  [
    "workspace-write",
    "read,grep,find,ls,edit,write",
    "Workspace-write: implement the requested changes only within the approved workspace.",
  ],
] as const) {
  it.instance(
    `Pi keeps ${mode} permissions across RPC turns`,
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const binaryPath = path.join(directory, "pi-consult-fixture.mjs")
        const fixture = new URL("../fixture/pi-rpc.mjs", import.meta.url).href
        yield* Effect.promise(() =>
          Bun.write(
            binaryPath,
            `
import assert from "node:assert/strict"
const args = process.argv.slice(2)
assert.deepEqual(args.slice(0, 2), ["--mode", "rpc"])
assert.equal(args.at(args.indexOf("--tools") + 1), ${JSON.stringify(tools)})
await import(${JSON.stringify(fixture)})
`,
          ),
        )
        const def = yield* PiConsultTool.pipe(
          Effect.provide(
            Layer.mock(Config.Service, {
              get: () => Effect.succeed({ external_agents: { pi: { enabled: true, binaryPath } } }),
            }),
          ),
        )
        const tool = yield* def.init()
        const target = { sessionID: SessionID.make("ses_pi_consult"), callID: "call_pi_consult" }
        const followUp = "Follow-up question"
        const permissions: string[] = []
        let activated = false
        let sent = false
        const result = yield* tool.execute(
          { prompt: "Initial question", permission_mode: mode },
          {
            ...target,
            messageID: MessageID.make("msg_pi_consult"),
            agent: "build",
            messages: [],
            abort: AbortSignal.timeout(5_000),
            ask: (request) => Effect.sync(() => void permissions.push(request.permission)),
            metadata: () =>
              Effect.sync(() => {
                if (!activated) {
                  activated = startAdvisorIntervention(target)
                } else if (advisorInterventionSnapshot(target)?.waitingForInput) {
                  if (sent) finishAdvisorIntervention(target)
                  else sent = sendAdvisorIntervention({ ...target, message: followUp })
                }
              }),
          },
        )
        const replies = result.metadata.transcript.filter((item) => item.kind === "message")
        expect(replies.map((item) => item.text)).toEqual([
          expect.stringContaining(`PI_REPLY_1: You are an external advisor consulted by OpenCode. ${instruction}`),
          expect.stringContaining(`PI_REPLY_2: You are an external advisor consulted by OpenCode. ${instruction}`),
        ])
        expect(replies[0]?.text).toEndWith("Initial question")
        expect(result.output).toEndWith(followUp)
        expect(result.metadata).toMatchObject({
          permission_mode: mode,
          session_id: expect.stringMatching(/^pi-fixture-/),
        })
        expect(permissions).toEqual(mode === "read-only" ? ["pi_consult"] : ["pi_consult", "external_consult_write"])
      }),
    10_000,
  )
}
