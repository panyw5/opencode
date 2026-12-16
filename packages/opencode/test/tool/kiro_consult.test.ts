import { describe, expect, test } from "bun:test"
import { chmod, writeFile } from "node:fs/promises"
import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { MessageID, SessionID } from "@/session/schema"
import {
  advisorInterventionSnapshot,
  finishAdvisorIntervention,
  sendAdvisorIntervention,
  startAdvisorIntervention,
} from "@/tool/advisor-intervention"
import { externalTurnFailure } from "@/tool/external-cli"
import { buildKiroArgs, kiroEventReader, KiroConsultTool, Parameters, type KiroRun } from "@/tool/kiro_consult"
import { Truncate } from "@/tool/truncate"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const event = (type: string, data: object) => JSON.stringify({ type, data })
const chunk = (text: string, sessionId = "kiro-session") =>
  event("sessionUpdate", {
    sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  })

function read(stdout: string, sessionId?: string) {
  const run: KiroRun = { sessionId, answer: "", truncated: false, completed: false }
  const reader = kiroEventReader(run)
  // Exercise chunks cutting across a record boundary and no final newline.
  reader.push(stdout.slice(0, 17))
  reader.push(stdout.slice(17))
  reader.finish()
  return run
}

const failure = (run: KiroRun, exitCode = 0) => externalTurnFailure({ advisor: "Kiro", exitCode, stderr: "", ...run })

const it = testEffect(
  Layer.mergeAll(Agent.defaultLayer, AppFileSystem.defaultLayer, CrossSpawnSpawner.defaultLayer, Truncate.defaultLayer),
)
const processTest = process.platform === "win32" ? it.instance.skip : it.instance

describe("Kiro headless consultation", () => {
  test("passes only explicit CLI options and protects the positional prompt", () => {
    const args = buildKiroArgs({ prompt: "--trust-all-tools", model: "model-id", sessionId: "exact-id" })
    expect(args.slice(0, -1)).toEqual([
      "chat",
      "--v3",
      "--no-interactive",
      "--output-format",
      "stream-json",
      "--trust-tools=",
      "--model",
      "model-id",
      "--resume-id",
      "exact-id",
      "--",
    ])
    expect(args.at(-1)).toMatch(/read-only[\s\S]+--trust-all-tools/i)
  })

  test("accepts only the supported permission modes", () => {
    const decode = Schema.decodeUnknownSync(Parameters)
    expect(decode({ prompt: "Review" }).permission_mode).toBeUndefined()
    expect(decode({ prompt: "Edit", permission_mode: "workspace-write" }).permission_mode).toBe("workspace-write")
    expect(() => decode({ prompt: "Edit", permission_mode: "trust-all-tools" })).toThrow()
  })

  test("uses the final snapshot without duplicating streamed text", () => {
    const run = read(
      [
        event("runStarted", { sessionId: "kiro-session" }),
        chunk("Hello"),
        chunk("foreign text", "other-session"),
        chunk(" world"),
        event("runFinished", { sessionId: "kiro-session", stopReason: "end_turn", finalText: "Hello world" }),
      ].join("\r\n"),
    )
    expect(run).toEqual({ sessionId: "kiro-session", answer: "Hello world", completed: true, truncated: false })
    expect(failure(run)).toBeUndefined()
    expect(failure(run, 1)).toContain("exit 1")
  })

  test("keeps streamed text if the final snapshot has less text", () => {
    const run = read(
      [
        chunk("Hello world"),
        event("runFinished", {
          sessionId: "kiro-session",
          stopReason: "end_turn",
          finalText: "Hello",
          finalTextTruncated: true,
        }),
      ].join("\n"),
    )
    expect(run.answer).toBe("Hello world")
    expect(run.truncated).toBe(false)
  })

  test("reports the actual pre-session auth error even at exit zero", () => {
    const run = read('{"type":"runError","data":{"sessionId":null,"stage":"auth","message":"Not logged in..."}}')
    expect(run.sessionId).toBeUndefined()
    expect(run.completed).toBe(false)
    expect(failure(run)).toContain("Not logged in... (auth)")
  })

  test("rejects partial, cancelled, refused, empty and mismatched turns", () => {
    expect(failure(read(chunk("partial")))).toContain("without a successful terminal event")
    for (const stopReason of ["cancelled", "refusal", "max_tokens"]) {
      expect(failure(read(event("runFinished", { stopReason, finalText: "partial" })))).toContain(stopReason)
    }
    expect(failure(read(event("runFinished", { stopReason: "end_turn" })))).toContain("empty response")
    expect(
      failure(read(event("runFinished", { sessionId: "other-session", finalText: "wrong" }), "kiro-session")),
    ).toContain("different session ID")
  })

  test("a trailing error wins over prior successful output", () => {
    const run = read(
      [
        event("runFinished", { finalText: "partial" }),
        event("runError", { stage: "workflow", message: "workflow run incomplete" }),
      ].join("\n"),
    )
    expect(run.completed).toBe(false)
    expect(failure(run)).toContain("workflow run incomplete")
  })

  test("bounds oversized lines and text and recovers at the next record", () => {
    const run: KiroRun = { answer: "", completed: false, truncated: false }
    const reader = kiroEventReader(run)
    reader.push("a".repeat(600_000))
    reader.push("b".repeat(600_000))
    reader.push(`\nnot json\n${chunk("x".repeat(300_000))}\n`)
    reader.push(event("runFinished", { stopReason: "end_turn" }))
    reader.finish()
    expect(run.answer.length).toBe(256_000)
    expect(run.completed).toBe(true)
    expect(run.truncated).toBe(true)
  })

  processTest("approves write access before spawning and carries it into the exact resumed session", () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const binaryPath = path.join(instance.directory, "kiro-fixture")
      const configHome = path.join(instance.directory, "kiro-home")
      yield* Effect.promise(async () => {
        await writeFile(
          binaryPath,
          `#!/bin/sh
set -eu
test "$KIRO_HOME" = ${JSON.stringify(configHome)}
test "$1 $2 $3 $4 $5 $6 $7 $8" = 'chat --v3 --no-interactive --output-format stream-json --trust-tools=fs_write --model mock-model'
shift 8
if [ "$1" = '--resume-id' ]; then
  test "$2 $3" = 'kiro-session --'
  case "$4" in *[Ww]orkspace-write*--not-an-option) ;; *) exit 1 ;; esac
  answer='Follow-up answer'
else
  test "$#" = 2
  test "$1" = '--'
  case "$2" in *[Ww]orkspace-write*'Initial question') ;; *) exit 1 ;; esac
  answer='Initial answer'
fi
printf '%s\n' '${event("runStarted", { sessionId: "kiro-session" })}'
printf '{"type":"runFinished","data":{"sessionId":"kiro-session","stopReason":"end_turn","finalText":"%s"}}' "$answer"
`,
        )
        await chmod(binaryPath, 0o700)
      })
      const def = yield* KiroConsultTool.pipe(
        Effect.provide(
          Layer.mock(Config.Service, {
            get: () => Effect.succeed({ external_agents: { kiro: { binaryPath, configHome, model: "mock-model" } } }),
          }),
        ),
      )
      const tool = yield* def.init()
      const target = { sessionID: SessionID.make("ses_kiro_process"), callID: "call_kiro_process" }
      let activated = false
      let waiting = 0
      const permissions: string[] = []
      const result = yield* tool.execute(
        { prompt: "Initial question", permission_mode: "workspace-write" },
        {
          ...target,
          messageID: MessageID.make("msg_kiro_process"),
          agent: "build",
          messages: [],
          abort: AbortSignal.timeout(10_000),
          ask: (request) =>
            Effect.sync(() => {
              permissions.push(request.permission)
            }),
          metadata: (update) =>
            Effect.sync(() => {
              const state = advisorInterventionSnapshot(target)
              if (!state) return
              if (!activated) {
                activated = true
                startAdvisorIntervention(target)
              }
              if (!update.metadata?.intervention?.waitingForInput) return
              const turn = waiting++
              queueMicrotask(() => {
                if (turn === 0) sendAdvisorIntervention({ ...target, message: "--not-an-option" })
                else finishAdvisorIntervention(target)
              })
            }),
        },
      )
      expect(result.output).toBe("Follow-up answer")
      expect(result.metadata.session_id).toBe("kiro-session")
      expect(result.metadata.mode).toBe("kiro")
      expect(result.metadata.permission_mode).toBe("workspace-write")
      expect(permissions).toEqual(["kiro_consult", "external_consult_write"])
    }),
  )
})
