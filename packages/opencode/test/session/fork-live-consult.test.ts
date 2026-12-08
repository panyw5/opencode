import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { SessionHistory } from "@/session/history"
import { SessionPrompt } from "@/session/prompt"
import { SessionFork } from "@/session/fork"
import { SessionLineage } from "@/session/lineage"
import { MessageID, PartID } from "@/session/schema"
import { ModelID, ProviderID } from "@/provider/schema"
import { makeExternalSessions, externalSessionID } from "@/session/external"
import { Agent } from "@/agent/agent"
import { Truncate } from "@/tool/truncate"
import { CodexConsultTool } from "@/tool/codex_consult"
import { Tool } from "@/tool/tool"
import { Config } from "@/config/config"
import { testEffect } from "../lib/effect"
import { testInstanceStoreLayer } from "../fixture/fixture"

const enabled = process.env.FORK_LIVE_CONSULT === "1"
const root = process.env.FORK_TEST_ROOT ?? "/private/tmp/opencode-fork-validation"
if (enabled && !root.startsWith("/private/tmp/")) throw new Error("Use an isolated temporary root")
const liveConfig = enabled ? await Bun.file(`${root}/config/opencode/opencode.json`).json() : {}
const it = testEffect(
  Layer.mergeAll(
    Session.defaultLayer,
    SessionStatus.defaultLayer,
    SessionHistory.defaultLayer,
    SessionPrompt.defaultLayer.pipe(Layer.provide(testInstanceStoreLayer)),
    CrossSpawnSpawner.defaultLayer,
    Agent.defaultLayer,
    Truncate.defaultLayer,
    Config.defaultLayer,
  ),
)
const run = enabled ? it.instance : it.instance.skip
run(
  "real isolated Codex consultation stays read-only while its seed branch independently answers",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const statuses = yield* SessionStatus.Service
      const prompt = yield* SessionPrompt.Service
      const [provider, ...modelName] = liveConfig.model.split("/")
      const model = { providerID: ProviderID.make(provider), modelID: ModelID.make(modelName.join("/")) }
      const parent = yield* sessions.create({})
      const user = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        sessionID: parent.id,
        role: "user",
        time: { created: Date.now() },
        agent: "build",
        model,
      })
      const assistant = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        sessionID: parent.id,
        role: "assistant",
        parentID: user.id,
        time: { created: Date.now() },
        agent: "build",
        mode: "build",
        ...model,
        path: { cwd: parent.directory, root: parent.directory },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      })
      const question = "Do not use tools. Remember CONSULT_TOKEN=jade-62. Reply exactly CONSULT_TOKEN=jade-62."
      const part = yield* sessions.updatePart({
        id: PartID.ascending(),
        sessionID: parent.id,
        messageID: assistant.id,
        type: "tool",
        tool: "codex_consult",
        callID: "isolated-real-consult",
        state: { status: "running", input: { prompt: question }, time: { start: Date.now() } },
      })
      const ctx: Tool.Context = {
        sessionID: parent.id,
        messageID: assistant.id,
        callID: part.callID,
        agent: "build",
        abort: AbortSignal.timeout(90_000),
        messages: [],
        ask: () => Effect.void,
        metadata: () => Effect.void,
      }
      const tool = yield* Tool.init(yield* CodexConsultTool)
      const result = yield* makeExternalSessions(sessions, statuses)
        .wrap(tool)
        .execute({ prompt: question, model: "gpt-6.1-terra", timeout_ms: 60_000 }, ctx)
      const childID = externalSessionID(parent.id, part.id)
      expect(result.metadata.externalSessionID).toBe(childID)
      const before = yield* sessions.messages({ sessionID: childID })
      expect(before.flatMap((m) => m.parts).some((p) => p.type === "text" && p.text.includes("jade-62"))).toBe(true)
      const request = { sessionID: childID, strategy: "context-seed" as const, target: { backend: "native" as const } }
      const preview = yield* SessionFork.preview(sessions, SessionFork.normalize(request))
      const branch = yield* sessions.fork({
        ...request,
        seedConsent: { previewHash: preview.previewHash!, acceptOmissions: true },
      })
      expect(branch.external).toBeUndefined()
      expect(branch.parentID).toBeUndefined()
      const answer = yield* prompt.prompt({
        sessionID: branch.id,
        model,
        parts: [
          {
            type: "text",
            text: "Do not use tools. What is CONSULT_TOKEN in the reference history? Reply only the value.",
          },
        ],
      })
      expect(answer.parts.some((p) => p.type === "text" && p.text.includes("jade-62"))).toBe(true)
      expect(SessionLineage.byTarget(branch.id)?.seed?.delivery).toBe("admitted")
      expect(yield* sessions.messages({ sessionID: childID })).toEqual(before)
      console.log(`REAL_CONSULT_PASS source=${childID} branch=${branch.id} token=jade-62 sourceUnchanged=true`)
    }),
  {
    config: {
      ...liveConfig,
      external_agents: {
        codex: {
          enabled: true,
          binaryPath: "/opt/homebrew/bin/codex",
          configHome: `${root}/codex`,
        },
      },
    },
  },
  120_000,
)
