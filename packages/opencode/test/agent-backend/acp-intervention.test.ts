import { describe, expect } from "bun:test"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { Effect, Fiber, Layer } from "effect"
import { acpBackend } from "@/agent-backend/acp"
import { MessageID, SessionID } from "@/session/schema"
import type { Tool } from "@/tool/tool"
import {
  advisorInterventionSnapshot,
  finishAdvisorIntervention,
  sendAdvisorIntervention,
  startAdvisorIntervention,
} from "@/tool/advisor-intervention"
import { requireInstance } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)
const LOG = "acp-intervention.jsonl"

type Record = { method?: string; params?: { prompt?: Array<{ text?: string }> }; pid?: number }

const records = (directory: string) =>
  Effect.promise(() =>
    readFile(path.join(directory, LOG), "utf8")
      .catch(() => "")
      .then((raw) =>
        raw
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record),
      ),
  )

const prompts = (list: Record[]) =>
  list.filter((item) => item.method === "session/prompt").map((item) => item.params?.prompt?.[0]?.text ?? "")

const cancels = (list: Record[]) => list.filter((item) => item.method === "session/cancel").length

describe("ACP in-flight advisor intervention", () => {
  it.instance(
    "cancels the active ACP turn and immediately sends the user intervention message on the same session",
    () =>
      Effect.gen(function* () {
        const ctx = yield* requireInstance
        const sessionID = SessionID.make("ses_acp_intervention")
        const callID = "call_acp_intervention_1"
        const backend = acpBackend("antigravity", {
          type: "acp",
          command: [process.execPath, `${import.meta.dir}/../fixture/acp-agent.mjs`],
          permission: "opencode",
          env: { ACP_FIXTURE_LOG: LOG },
        })
        const toolCtx: Tool.Context = {
          sessionID,
          messageID: MessageID.make("msg_acp_intervention"),
          callID,
          agent: "build",
          messages: [],
          abort: AbortSignal.timeout(15000),
          metadata: () => Effect.void,
          ask: () => Effect.void,
        }

        const fiber = yield* backend.execute({ prompt: "stall-ack" }, toolCtx).pipe(Effect.forkChild)

        yield* pollWithTimeout(
          records(ctx.directory).pipe(
            Effect.map((list) => (prompts(list).some((item) => item.endsWith("\n\nstall-ack")) ? true : undefined)),
          ),
          "fixture did not receive initial stall-ack prompt",
        )

        expect(startAdvisorIntervention({ sessionID, callID })).toBe(true)
        expect(sendAdvisorIntervention({ sessionID, callID, message: "pid" })).toBe(true)

        yield* pollWithTimeout(
          Effect.sync(() => (advisorInterventionSnapshot({ sessionID, callID })?.waitingForInput ? true : undefined)),
          "intervention did not finish steered turn and enter waitingForInput",
        )

        expect(finishAdvisorIntervention({ sessionID, callID })).toBe(true)
        const result = yield* Fiber.join(fiber)
        const list = yield* records(ctx.directory)
        const firstPrompt = list.find((item) => item.method === "session/prompt")

        expect(cancels(list)).toBe(1)
        expect(prompts(list).some((item) => item.endsWith("\n\npid"))).toBe(true)
        expect(firstPrompt?.pid).toBeNumber()
        expect(result.output).toContain(`PID=${firstPrompt?.pid}`)
      }),
    { git: true },
    { timeout: 20000 },
  )
})
