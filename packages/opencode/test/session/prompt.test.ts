import { NodeFileSystem } from "@effect/platform-node"
import { FetchHttpClient } from "effect/unstable/http"
import { expect } from "bun:test"
import { Cause, Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Stream } from "effect"
import path from "path"
import { fileURLToPath, pathToFileURL } from "url"
import { NamedError } from "@opencode-ai/core/util/error"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { BackgroundJob } from "@/background/job"
import { BackgroundShell } from "@/background/shell"
import { BackgroundGptPro } from "@/background/gpt-pro"
import { Bus } from "../../src/bus"
import { GlobalBus } from "../../src/bus/global"
import { Command } from "../../src/command"
import { Config } from "@/config/config"
import { LSP } from "@/lsp/lsp"
import { MCP } from "../../src/mcp"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { Provider as ProviderSvc } from "@/provider/provider"
import { Env } from "../../src/env"
import { Git } from "../../src/git"
import { Image } from "../../src/image/image"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Question } from "../../src/question"
import { Todo } from "../../src/session/todo"
import { Session } from "@/session/session"
import { SessionMessageTable, SessionTable } from "../../src/session/session.sql"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { SessionCompaction } from "../../src/session/compaction"
import { SessionSummary } from "../../src/session/summary"
import { Instruction } from "../../src/session/instruction"
import { SessionProcessor } from "../../src/session/processor"
import { ScheduledTaskUnattended } from "../../src/scheduled-task/unattended"
import { runtime as imRuntime } from "../../src/im/service"
import { registry as imTransports, transportCapabilities } from "../../src/im/transport"
import { NormalizedMessage, Target } from "../../src/im/model"
import { mkdir } from "node:fs/promises"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionChannel } from "../../src/agent-backend/channel"
import { SessionRevert } from "../../src/session/revert"
import { SessionRunState } from "../../src/session/run-state"
import { SessionHistory } from "../../src/session/history"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { SessionInput } from "../../src/session/input"
import { SessionV2 } from "../../src/v2/session"
import { Skill } from "../../src/skill"
import { SystemPrompt } from "../../src/session/system"
import { Shell } from "../../src/shell/shell"
import { Snapshot } from "../../src/snapshot"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import * as Log from "@opencode-ai/core/util/log"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import * as Database from "../../src/storage/db"
import { Ripgrep } from "../../src/file/ripgrep"
import { Format } from "../../src/format"
import { Reference } from "../../src/reference/reference"
import { RepositoryCache } from "../../src/reference/repository-cache"
import { TestInstance, testInstanceStoreLayer, tmpdirScoped } from "../fixture/fixture"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"
import { reply, TestLLMServer } from "../lib/llm-server"
import { SyncEvent } from "@/sync"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { ScheduledTaskRepository } from "@/scheduled-task/repository"
import { ProjectTask } from "@/project-task/service"
import { setContextLocale } from "@/session/context-locale"
import { InstanceState } from "@/effect/instance-state"
import { IMOwner } from "@/im/owner"
import { IM } from "@/im/service"
import { IMSubscription } from "@/im/subscription"
import { Browser } from "../../src/browser"
import type { GptProCommand, GptProJob } from "@opencode-ai/util/gpt-pro"

void Log.init({ print: false })

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    repair: () => Effect.void,
    summarize: () => Effect.void,
    invalidate: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
  }),
)

const ref = {
  providerID: ProviderID.make("test"),
  modelID: ModelID.make("test-model"),
}

function withSh<A, E, R>(fx: () => Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const prev = process.env.SHELL
      process.env.SHELL = "/bin/sh"
      Shell.preferred.reset()
      return prev
    }),
    () => fx(),
    (prev) =>
      Effect.sync(() => {
        if (prev === undefined) delete process.env.SHELL
        else process.env.SHELL = prev
        Shell.preferred.reset()
      }),
  )
}

function toolPart(parts: MessageV2.Part[]) {
  return parts.find((part): part is MessageV2.ToolPart => part.type === "tool")
}

type CompletedToolPart = MessageV2.ToolPart & { state: MessageV2.ToolStateCompleted }
type ErrorToolPart = MessageV2.ToolPart & { state: MessageV2.ToolStateError }

function completedTool(parts: MessageV2.Part[]) {
  const part = toolPart(parts)
  expect(part?.state.status).toBe("completed")
  return part?.state.status === "completed" ? (part as CompletedToolPart) : undefined
}

function errorTool(parts: MessageV2.Part[]) {
  const part = toolPart(parts)
  expect(part?.state.status).toBe("error")
  return part?.state.status === "error" ? (part as ErrorToolPart) : undefined
}

const mcp = Layer.succeed(
  MCP.Service,
  MCP.Service.of({
    status: () => Effect.succeed({}),
    clients: () => Effect.succeed({}),
    tools: () => Effect.succeed({}),
    prompts: () => Effect.succeed({}),
    resources: () => Effect.succeed({}),
    add: () => Effect.succeed({ status: { status: "disabled" as const } }),
    connect: () => Effect.void,
    disconnect: () => Effect.void,
    getPrompt: () => Effect.succeed(undefined),
    readResource: () => Effect.succeed(undefined),
    startAuth: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
    authenticate: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
    finishAuth: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
    removeAuth: () => Effect.void,
    supportsOAuth: () => Effect.succeed(false),
    hasStoredTokens: () => Effect.succeed(false),
    getAuthStatus: () => Effect.succeed("not_authenticated" as const),
  }),
)

const lsp = Layer.succeed(
  LSP.Service,
  LSP.Service.of({
    init: () => Effect.void,
    status: () => Effect.succeed([]),
    hasClients: () => Effect.succeed(false),
    touchFile: () => Effect.void,
    diagnostics: () => Effect.succeed({}),
    hover: () => Effect.succeed(undefined),
    definition: () => Effect.succeed([]),
    references: () => Effect.succeed([]),
    implementation: () => Effect.succeed([]),
    documentSymbol: () => Effect.succeed([]),
    workspaceSymbol: () => Effect.succeed([]),
    prepareCallHierarchy: () => Effect.succeed([]),
    incomingCalls: () => Effect.succeed([]),
    outgoingCalls: () => Effect.succeed([]),
  }),
)

const status = SessionStatus.layer.pipe(Layer.provideMerge(Bus.layer))
const run = SessionRunState.layer.pipe(Layer.provide(status), Layer.provide(SessionHistory.defaultLayer))
const infra = Layer.mergeAll(NodeFileSystem.layer, CrossSpawnSpawner.defaultLayer)

const processorCreateStarted: Array<() => void> = []
const blockingGracefulAborts = new Map<SessionID, number>()
const blockingProcessor = Layer.succeed(
  SessionProcessor.Service,
  SessionProcessor.Service.of({
    create: () => Effect.sync(() => processorCreateStarted.shift()?.()).pipe(Effect.andThen(Effect.never)),
    prepareGracefulAbort: (sessionID: SessionID) =>
      Effect.sync(() => {
        blockingGracefulAborts.set(sessionID, Date.now())
      }),
    consumeGracefulAbort: (sessionID: SessionID) =>
      Effect.sync(() => {
        const armedAt = blockingGracefulAborts.get(sessionID)
        if (armedAt === undefined) return false
        blockingGracefulAborts.delete(sessionID)
        return Date.now() - armedAt < 60_000
      }),
  }),
)

function makePrompt(input?: { processor?: "blocking"; browser?: Layer.Layer<Browser.Service, never, never> }) {
  const deps = Layer.mergeAll(
    Session.defaultLayer,
    Snapshot.defaultLayer,
    LLM.defaultLayer,
    Env.defaultLayer,
    AgentSvc.defaultLayer,
    Command.defaultLayer,
    Permission.defaultLayer,
    Plugin.defaultLayer,
    Config.defaultLayer,
    ProviderSvc.defaultLayer,
    IMOwner.defaultLayer,
    IM.defaultLayer,
    IMSubscription.defaultLayer,
    lsp,
    mcp,
    AppFileSystem.defaultLayer,
    BackgroundJob.defaultLayer,
    BackgroundShell.defaultLayer,
    SessionInput.defaultLayer,
    status,
    SyncEvent.defaultLayer,
    EventV2Bridge.defaultLayer,
  ).pipe(Layer.provideMerge(infra))
  const question = Question.layer.pipe(Layer.provideMerge(deps))
  const todo = Todo.layer.pipe(Layer.provideMerge(deps))
  const browserLayer = input?.browser ?? Browser.defaultLayer
  const registry = ToolRegistry.layer.pipe(
    Layer.provide(testInstanceStoreLayer),
    Layer.provide(Skill.defaultLayer),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(CrossSpawnSpawner.defaultLayer),
    Layer.provide(RepositoryCache.defaultLayer),
    Layer.provide(Git.defaultLayer),
    Layer.provide(Reference.defaultLayer),
    Layer.provide(Ripgrep.defaultLayer),
    Layer.provide(Format.defaultLayer),
    Layer.provide(browserLayer),
    Layer.provide(RuntimeFlags.layer({ experimentalEventSystem: true })),
    Layer.provide(ProjectTask.defaultLayer),
    Layer.provideMerge(todo),
    Layer.provideMerge(question),
    Layer.provideMerge(deps),
  )
  const trunc = Truncate.layer.pipe(Layer.provideMerge(deps))
  const channel = SessionChannel.layer.pipe(
    Layer.provideMerge(registry),
    Layer.provideMerge(trunc),
    Layer.provideMerge(deps),
  )
  const proc =
    input?.processor === "blocking"
      ? blockingProcessor
      : SessionProcessor.layer.pipe(
          Layer.provide(summary),
          Layer.provide(Image.defaultLayer),
          Layer.provide(RuntimeFlags.layer({ experimentalEventSystem: true })),
          Layer.provideMerge(run),
          Layer.provideMerge(deps),
        )
  const compact = SessionCompaction.layer.pipe(
    Layer.provide(RuntimeFlags.layer({ experimentalEventSystem: true })),
    Layer.provideMerge(proc),
    Layer.provideMerge(deps),
  )
  return SessionPrompt.layer.pipe(
    Layer.provide(SessionHistory.defaultLayer),
    Layer.provide(browserLayer),
    Layer.provide(BackgroundGptPro.defaultLayer),
    Layer.provideMerge(SessionRevert.defaultLayer),
    Layer.provide(Image.defaultLayer),
    Layer.provide(Reference.defaultLayer),
    Layer.provide(summary),
    Layer.provideMerge(run),
    Layer.provideMerge(compact),
    Layer.provideMerge(proc),
    Layer.provideMerge(registry),
    Layer.provideMerge(trunc),
    Layer.provideMerge(channel),
    Layer.provide(Instruction.defaultLayer),
    Layer.provide(SystemPrompt.defaultLayer),
    Layer.provide(RuntimeFlags.layer({ experimentalEventSystem: true })),
    Layer.provide(ProjectTask.defaultLayer),
    Layer.provideMerge(deps),
    Layer.provide(summary),
  )
}

function makeHttp(input?: { processor?: "blocking"; browser?: Layer.Layer<Browser.Service, never, never> }) {
  return Layer.mergeAll(TestLLMServer.layer, ProjectTask.defaultLayer, makePrompt(input))
}

function makeHttpNoLLMServer(input?: { processor?: "blocking"; browser?: Layer.Layer<Browser.Service, never, never> }) {
  return makePrompt(input)
}

const it = testEffect(makeHttp())
const directGptProCalls: GptProCommand[] = []
const directMentionBrowser = Layer.mock(Browser.Service, {
  gptPro: (owner, input) =>
    Effect.sync(() => {
      directGptProCalls.push(input)
      return {
        id: "gpt_direct_mention",
        owner,
        requestID: input.requestID ?? "direct-request",
        phase: "completed",
        background: false,
        prompt: input.prompt ?? "Review the provided files",
        url: "https://chatgpt.com/c/gpt_direct_mention",
        createdAt: 1,
        updatedAt: 2,
        submitted: true,
        revision: 1,
        model: "GPT-6 Pro",
        text: "Direct mention answer",
        html: "<p>Direct mention answer</p>",
      } satisfies GptProJob
    }),
})
const directMentionIt = testEffect(makeHttp({ browser: directMentionBrowser }))
it.instance(
  "Pro progress enters the timeline without interrupting an active request and final output wakes an idle session",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const inbox = yield* SessionInput.Service
      const chat = yield* sessions.create({
        title: "Pro live input",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* user(chat.id, "independent exploration")
      const gate = yield* Deferred.make<void>()
      yield* llm.push(
        reply().wait(deferredAsPromise(gate)).text("independent work finished").stop(),
        reply().text("used the new Pro progress").stop(),
        reply().text("used the final Pro result").stop(),
      )
      const firstRun = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      yield* inbox.admit({
        id: "evt_pro_progress",
        sessionID: chat.id,
        source: "background-gpt-pro",
        prompt: {
          text: "PRO_PARTIAL_MARKER",
          agent: "build",
          model: ref,
          metadata: { kind: "background-gpt-pro-injection", phase: "generating" },
        },
      })
      yield* prompt.drain(chat.id)
      expect(yield* llm.calls).toBe(1)
      const liveParts = (yield* sessions.messages({ sessionID: chat.id })).flatMap((m) => m.parts)
      expect(liveParts.some((p) => p.type === "text" && p.text === "PRO_PARTIAL_MARKER")).toBe(true)
      yield* Deferred.succeed(gate, undefined)
      yield* awaitWithTimeout(Fiber.await(firstRun), "active request did not finish", "3 seconds")
      yield* awaitWithTimeout(llm.wait(2), "progress was not consumed", "3 seconds")
      expect(JSON.stringify((yield* llm.inputs)[1]?.messages)).toContain("PRO_PARTIAL_MARKER")
      yield* inbox.admit({
        id: "evt_pro_final",
        sessionID: chat.id,
        source: "background-gpt-pro",
        prompt: {
          text: "PRO_FINAL_MARKER",
          agent: "build",
          model: ref,
          metadata: { kind: "background-gpt-pro-injection", phase: "completed" },
        },
      })
      yield* prompt.drain(chat.id)
      expect(yield* llm.calls).toBe(3)
      expect(JSON.stringify((yield* llm.inputs)[2]?.messages)).toContain("PRO_FINAL_MARKER")
      expect(yield* inbox.pending(chat.id)).toHaveLength(0)
      expect(yield* inbox.promotedUnacked(chat.id)).toHaveLength(0)
    }),
  5_000,
)
const noLLMServer = testEffect(makeHttpNoLLMServer())
const ownerCancellationCalls: Array<{ directory: string; sessionID: string }> = []
const ownerCancellationBrowser = Layer.mock(Browser.Service, {
  cancelGptProOwner: (directory, sessionID) =>
    Effect.sync(() => {
      ownerCancellationCalls.push({ directory, sessionID })
      return 1
    }),
})
const ownerCancellationServer = testEffect(makeHttpNoLLMServer({ browser: ownerCancellationBrowser }))
const ownerCancellationLiveServer = testEffect(
  Layer.mergeAll(TestLLMServer.layer, ProjectTask.defaultLayer, makePrompt({ browser: ownerCancellationBrowser })),
)
let ownerCancellationBridgeStarted = false
const unresponsiveOwnerCancellationBrowser = Layer.mock(Browser.Service, {
  cancelGptProOwner: () =>
    Effect.sync(() => {
      ownerCancellationBridgeStarted = true
    }).pipe(Effect.andThen(Effect.never)),
})
const unresponsiveOwnerCancellationServer = testEffect(
  makeHttpNoLLMServer({ browser: unresponsiveOwnerCancellationBrowser }),
)
const raceNoLLMServer = testEffect(makeHttpNoLLMServer({ processor: "blocking" }))
const unix = process.platform !== "win32" ? it.instance : it.instance.skip
const unixNoLLMServer = process.platform !== "win32" ? noLLMServer.instance : noLLMServer.instance.skip

// Config that registers a custom "test" provider with a "test-model" model
// so provider model lookup succeeds inside the loop.
const cfg = {
  provider: {
    test: {
      name: "Test",
      id: "test",
      env: [],
      npm: "@ai-sdk/openai-compatible",
      models: {
        "test-model": {
          id: "test-model",
          name: "Test Model",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: true,
          release_date: "2025-01-01",
          limit: { context: 100000, output: 10000 },
          cost: { input: 0, output: 0 },
          options: {},
        },
      },
      options: {
        apiKey: "test-key",
        baseURL: "http://localhost:1/v1",
      },
    },
  },
}

function providerCfg(url: string) {
  return {
    ...cfg,
    provider: {
      ...cfg.provider,
      test: {
        ...cfg.provider.test,
        options: {
          ...cfg.provider.test.options,
          baseURL: url,
        },
      },
    },
  }
}

it.instance("external agent mentions reach the current model without starting a consultation", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "External consult guidance" })
    const parts = yield* prompt.resolvePromptParts("@codex @claude Review this fixture")
    expect(parts.filter((part) => part.type === "agent").map((part) => part.name).sort()).toEqual(["claude", "codex"])
    yield* llm.push(reply().text("Mock model response").stop())
    yield* prompt.prompt({ sessionID: chat.id, agent: "build", model: ref, parts })
    expect(yield* llm.calls).toBe(1)
    const input = JSON.stringify((yield* llm.inputs)[0]?.messages)
    expect(input).toContain("Review this fixture")
    expect(input).toContain("For @codex, use the codex_consult tool")
    expect(input).toContain("For @claude, use the claude_consult tool")
    expect(input).not.toContain("call the task tool with subagent")
    const messages = yield* sessions.messages({ sessionID: chat.id })
    expect(messages.map((message) => message.info.role)).toEqual(["user", "assistant"])
    expect(messages.flatMap((message) => message.parts).some((part) => part.type === "tool")).toBe(false)
  }),
)

it.instance("an explicit consult call sends the model's curated prompt to the configured ACP advisor", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      external_agents: { claude: { enabled: true } },
      agent_backends: {
        claude: {
          type: "acp",
          command: [process.execPath, `${import.meta.dir}/../fixture/acp-agent.mjs`],
          env: { ACP_FIXTURE_LOG: "consult-acp.jsonl" },
        },
      },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Curated consultation",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    const original = "@claude Suggest a title for the README. Keep USER_ONLY_MARKER in this conversation."
    const curated = "Suggest a concise README title for this project."
    yield* llm.push(
      reply().tool("claude_consult", { prompt: curated }).stop(),
      reply().text("Consultation reviewed.").stop(),
    )
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      model: ref,
      parts: yield* prompt.resolvePromptParts(original),
    })
    expect(JSON.stringify((yield* llm.inputs)[0]?.messages)).toContain(original)
    const requests = yield* Effect.promise(() => Bun.file(path.join(dir, "consult-acp.jsonl")).text())
    const prompts = requests
      .trim()
      .split("\n")
      .map((line) => {
        const request: { method?: string; params?: { prompt?: { type: string; text?: string }[] } } = JSON.parse(line)
        return request
      })
      .filter((request) => request.method === "session/prompt")
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.params?.prompt).toEqual([
      { type: "text", text: `You are an external advisor consulted by OpenCode. Do not modify files.\n\n${curated}` },
    ])
    expect(requests).not.toContain("USER_ONLY_MARKER")
  }),
)

directMentionIt.instance(
  "direct @gpt-pro passes local and pasted files as named, short-lived attachments",
  () =>
    Effect.gen(function* () {
      directGptProCalls.length = 0
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Direct GPT-Pro attachments",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      const localFile = path.join(dir, "local-note.txt")
      yield* writeText(localFile, "local source file")
      yield* llm.push(reply().text("Summarize the attached review.").stop())
      const photon = yield* Effect.promise(() => import("@silvia-odwyer/photon-node"))
      const source = new photon.PhotonImage(new Uint8Array([255, 255, 255, 255]), 1, 1)
      const png = Buffer.from(source.get_bytes())
      source.free()
      const markdown = Buffer.from("# pasted markdown\n")
      const pdf = Buffer.from("%PDF-1.4\nminimal fixture\n")
      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        parts: [
          { type: "text", text: "Review these files" },
          { type: "agent", name: "gpt-pro" },
          {
            type: "file",
            mime: "text/plain",
            filename: "local-note.txt",
            url: pathToFileURL(localFile).href,
          },
          {
            type: "file",
            mime: "image/png",
            filename: "pasted image.png",
            url: `data:image/png;base64,${png.toString("base64")}`,
          },
          {
            type: "file",
            mime: "text/markdown",
            filename: "pasted.md",
            url: `data:text/markdown;base64,${markdown.toString("base64")}`,
          },
          {
            type: "file",
            mime: "application/pdf",
            filename: "pasted.pdf",
            url: `data:application/pdf;base64,${pdf.toString("base64")}`,
          },
        ],
      })
      const consult = directGptProCalls.find((call) => call.action === "consult")
      expect(consult?.attachments?.map(({ name, mime }) => ({ name, mime }))).toEqual([
        { name: "local-note.txt", mime: "text/plain" },
        { name: "pasted image.png", mime: "image/png" },
        { name: "pasted.md", mime: "text/markdown" },
        { name: "pasted.pdf", mime: "application/pdf" },
      ])
      const pastedPath = consult?.attachments?.[1]?.path
      expect(yield* Effect.promise(() => Bun.file(pastedPath!).exists())).toBe(false)
      expect(yield* Effect.promise(() => Bun.file(localFile).text())).toBe("local source file")
      const messages = yield* sessions.messages({ sessionID: chat.id })
      const user = messages.find(
        (message) =>
          message.info.role === "user" &&
          message.parts.some((part) => part.type === "agent" && part.name === "gpt-pro"),
      )
      const fileParts = user?.parts.filter((part): part is MessageV2.FilePart => part.type === "file") ?? []
      expect(fileParts.map((part) => ({ filename: part.filename, mime: part.mime, url: part.url }))).toEqual([
        { filename: "local-note.txt", mime: "text/plain", url: pathToFileURL(localFile).href },
        { filename: "pasted image.png", mime: "image/png", url: `data:image/png;base64,${png.toString("base64")}` },
        {
          filename: "pasted.md",
          mime: "text/markdown",
          url: `data:text/markdown;base64,${markdown.toString("base64")}`,
        },
        {
          filename: "pasted.pdf",
          mime: "application/pdf",
          url: `data:application/pdf;base64,${pdf.toString("base64")}`,
        },
      ])
      expect(user?.parts.some((part) => part.type === "text" && part.text.startsWith("Called the Read tool"))).toBe(
        false,
      )
      const consultPart = messages
        .flatMap((message) => message.parts)
        .find((part) => part.type === "tool" && part.tool === "gpt_pro_consult")
      expect(consultPart?.type).toBe("tool")
      if (consultPart?.type === "tool") {
        expect(consultPart.state.input).not.toHaveProperty("files")
        expect(JSON.stringify(consultPart.state.input)).not.toContain(localFile)
      }
    }),
  { config: cfg },
)

directMentionIt.instance(
  "direct @gpt-pro does not dispatch when an explicitly attached file disappears before resolution",
  () =>
    Effect.gen(function* () {
      directGptProCalls.length = 0
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Missing direct GPT-Pro attachment" })
      const existing = path.join(dir, "available-file.txt")
      const missing = path.join(dir, "vanishing-file.txt")
      yield* writeText(existing, "available content")
      yield* llm.push(reply().text("Continue without the rejected attachment.").stop())
      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        parts: [
          { type: "text", text: "Review this file" },
          { type: "agent", name: "gpt-pro" },
          {
            type: "file",
            mime: "text/plain",
            filename: "available-file.txt",
            url: pathToFileURL(existing).href,
          },
          {
            type: "file",
            mime: "text/plain",
            filename: "vanishing-file.txt",
            url: pathToFileURL(missing).href,
          },
        ],
      })
      expect(directGptProCalls).toHaveLength(0)
      const parts = (yield* sessions.messages({ sessionID: chat.id })).flatMap((message) => message.parts)
      const failed = parts.find((part) => part.type === "tool" && part.tool === "gpt_pro_consult")
      const followup = parts.find(
        (part) => part.type === "text" && part.synthetic && part.text.includes("GPT-Pro consultation failed"),
      )
      expect(failed?.type).toBe("tool")
      expect(followup?.type).toBe("text")
      if (failed?.type === "tool") {
        expect(failed.state.status).toBe("error")
        if (failed.state.status === "error") {
          expect(failed.state.error).toContain("GPT-Pro attachment not found: vanishing-file.txt")
        }
      }
      if (followup?.type === "text") {
        expect(followup.text).toContain("No advisor answer was returned")
        expect(followup.text).not.toContain("tool result is already in this conversation")
        expect(followup.text).toContain("Do not automatically retry or resend the request")
        expect(followup.text).toContain("do not upload only the remaining files")
        expect(followup.text).toContain("do not replace the consultation with a local Read")
      }
    }),
  { config: cfg },
)

directMentionIt.instance(
  "direct @gpt-pro allows attachment text that mentions the read-failure message",
  () =>
    Effect.gen(function* () {
      directGptProCalls.length = 0
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Read-failure phrase in attachment" })
      const localFile = path.join(dir, "quoted-error.txt")
      yield* writeText(localFile, "Read tool failed to read is just quoted text.")
      yield* llm.push(reply().text("The file is readable.").stop())
      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        parts: [
          { type: "text", text: "Review this file" },
          { type: "agent", name: "gpt-pro" },
          { type: "file", mime: "text/plain", filename: "quoted-error.txt", url: pathToFileURL(localFile).href },
        ],
      })
      const consult = directGptProCalls.find((call) => call.action === "consult")
      expect(consult?.attachments?.map((attachment) => attachment.name)).toEqual(["quoted-error.txt"])
    }),
  { config: cfg },
)

directMentionIt.instance(
  "direct @gpt-pro allows a question without attachments",
  () =>
    Effect.gen(function* () {
      directGptProCalls.length = 0
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Direct GPT-Pro without attachments" })
      yield* llm.push(reply().text("No file attachments were provided.").stop())
      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        parts: [
          { type: "text", text: "What is the main risk here?" },
          { type: "agent", name: "gpt-pro" },
        ],
      })
      const consult = directGptProCalls.find((call) => call.action === "consult")
      expect(consult).toBeDefined()
      expect(consult?.attachments ?? []).toEqual([])
    }),
  { config: cfg },
)

directMentionIt.instance(
  "direct @gpt-pro records malformed attachments as a tool error without calling the browser",
  () =>
    Effect.gen(function* () {
      directGptProCalls.length = 0
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Malformed direct GPT-Pro attachment" })
      yield* llm.push(reply().text("Continue without the rejected attachment.").stop())
      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        parts: [
          { type: "text", text: "Review this" },
          { type: "agent", name: "gpt-pro" },
          {
            type: "file",
            mime: "text/plain",
            filename: "remote.txt",
            url: "https://example.invalid/remote.txt",
          },
        ],
      })
      expect(directGptProCalls).toHaveLength(0)
      const parts = (yield* sessions.messages({ sessionID: chat.id })).flatMap((message) => message.parts)
      const failed = parts.find((part) => part.type === "tool" && part.tool === "gpt_pro_consult")
      expect(failed?.type).toBe("tool")
      if (failed?.type === "tool") {
        expect(failed.state.status).toBe("error")
        if (failed.state.status === "error")
          expect(failed.state.error).toContain("GPT-Pro attachment source is unsupported: remote.txt")
      }
    }),
  { config: cfg },
)

directMentionIt.instance(
  "direct @gpt-pro permission denial records an error and dispatches no browser command",
  () =>
    Effect.gen(function* () {
      directGptProCalls.length = 0
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Denied direct GPT-Pro attachment",
        permission: [{ permission: "*", pattern: "*", action: "deny" }],
      })
      const localFile = path.join(dir, "denied.txt")
      yield* writeText(localFile, "must not be read")
      yield* llm.push(reply().text("Continue without the denied attachment.").stop())
      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        parts: [
          { type: "text", text: "Review this" },
          { type: "agent", name: "gpt-pro" },
          { type: "file", mime: "text/plain", filename: "denied.txt", url: pathToFileURL(localFile).href },
        ],
      })
      expect(directGptProCalls).toHaveLength(0)
      const parts = (yield* sessions.messages({ sessionID: chat.id })).flatMap((message) => message.parts)
      const failed = parts.find((part) => part.type === "tool" && part.tool === "gpt_pro_consult")
      expect(failed?.type).toBe("tool")
      if (failed?.type === "tool") expect(failed.state.status).toBe("error")
    }),
  { config: cfg },
)

const writeText = Effect.fn("test.writeText")(function* (file: string, text: string) {
  const fs = yield* AppFileSystem.Service
  yield* fs.writeWithDirs(file, text)
})

const ensureDir = Effect.fn("test.ensureDir")(function* (dir: string) {
  const fs = yield* AppFileSystem.Service
  yield* fs.ensureDir(dir)
})

const writeConfig = Effect.fn("test.writeConfig")(function* (dir: string, config: Partial<Config.Info>) {
  yield* writeText(
    path.join(dir, "opencode.json"),
    JSON.stringify({ $schema: "https://opencode.ai/config.json", ...config }),
  )
})

const useServerConfig = Effect.fn("test.useServerConfig")(function* (config: (url: string) => Partial<Config.Info>) {
  const { directory: dir } = yield* TestInstance
  const llm = yield* TestLLMServer
  yield* writeConfig(dir, config(llm.url))
  return { dir, llm }
})

// Wait for a session's runner to enter a busy state. SessionStatus is flipped to
// "busy" inside Runner.startShell's modifyEffect at the same moment the runner
// is registered, so this is a deterministic readiness signal — cancel can't
// no-op once we observe it.
const waitForBusy = (sessionID: SessionID, duration: Duration.Input = "2 seconds") =>
  pollWithTimeout(
    Effect.gen(function* () {
      const status = yield* SessionStatus.Service
      const s = yield* status.get(sessionID)
      return s.type === "busy" ? (true as const) : undefined
    }),
    `session ${sessionID} never became busy`,
    duration,
  )

const hasBash = Effect.sync(() => Bun.which("bash") !== null)

const deferredAsPromise = <A>(deferred: Deferred.Deferred<A>): PromiseLike<A> => ({
  then: (onfulfilled, onrejected) => {
    Effect.runFork(
      Deferred.await(deferred).pipe(
        Effect.match({
          onFailure: (error) => {
            onrejected?.(error)
          },
          onSuccess: (value) => {
            onfulfilled?.(value)
          },
        }),
      ),
    )
    return deferredAsPromise(deferred) as PromiseLike<never>
  },
})

function defer<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const succeedVoid = (deferred: Deferred.Deferred<void>) => {
  Effect.runSync(Deferred.succeed(deferred, void 0).pipe(Effect.ignore))
}

const user = Effect.fn("test.user")(function* (sessionID: SessionID, text: string) {
  const session = yield* Session.Service
  const msg = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: msg.id,
    sessionID,
    type: "text",
    text,
  })
  return msg
})

const seed = Effect.fn("test.seed")(function* (sessionID: SessionID, opts?: { finish?: string }) {
  const session = yield* Session.Service
  const msg = yield* user(sessionID, "hello")
  const assistant: MessageV2.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    parentID: msg.id,
    sessionID,
    mode: "build",
    agent: "build",
    cost: 0,
    path: { cwd: "/tmp", root: "/tmp" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    time: { created: Date.now(), ...(opts?.finish ? { completed: Date.now() + 1 } : {}) },
    ...(opts?.finish ? { finish: opts.finish } : {}),
  }
  yield* session.updateMessage(assistant)
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: assistant.id,
    sessionID,
    type: "text",
    text: "hi there",
  })
  return { user: msg, assistant }
})

const addSubtask = (sessionID: SessionID, messageID: MessageID, model = ref) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    yield* session.updatePart({
      id: PartID.ascending(),
      messageID,
      sessionID,
      type: "subtask",
      prompt: "look into the cache key path",
      description: "inspect bug",
      agent: "general",
      model,
    })
  })

const boot = Effect.fn("test.boot")(function* (input?: { title?: string }) {
  const config = yield* Config.Service
  const prompt = yield* SessionPrompt.Service
  const run = yield* SessionRunState.Service
  const sessions = yield* Session.Service
  yield* config.get()
  const chat = yield* sessions.create(input ?? { title: "Pinned" })
  return { prompt, run, sessions, chat }
})

// Loop semantics

noLLMServer.instance("session creation persists the active location internally", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const ctx = yield* InstanceState.context
    const chat = yield* sessions.create({ title: "Location dual-write" })
    const row = Database.use((db) => db.select().from(SessionTable).where(Database.eq(SessionTable.id, chat.id)).get())

    expect(row?.location_id).toBe(ctx.location.id)
    expect("locationID" in chat).toBe(false)
  }),
)

noLLMServer.instance("refuses to run a session from a different instance directory", () =>
  Effect.gen(function* () {
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Cross-instance ownership guard" })
    yield* user(chat.id, "must stay in the owner instance")
    Database.use((db) =>
      db
        .update(SessionTable)
        .set({ directory: "/tmp/different-instance" })
        .where(Database.eq(SessionTable.id, chat.id))
        .run(),
    )

    const exit = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.pretty(exit.cause)).toContain("belongs to /tmp/different-instance")
      expect(Cause.pretty(exit.cause)).toContain("ran in")
    }
    const messages = yield* sessions.messages({ sessionID: chat.id })
    expect(messages.filter((message) => message.info.role === "assistant")).toHaveLength(0)
  }),
)

noLLMServer.instance("cancel succeeds for a session owned by another instance directory", () =>
  Effect.gen(function* () {
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Cross-instance cancel" })
    const seeded = yield* seed(chat.id)
    Database.use((db) =>
      db
        .update(SessionTable)
        .set({ directory: "/tmp/different-instance" })
        .where(Database.eq(SessionTable.id, chat.id))
        .run(),
    )

    yield* prompt.cancel(chat.id)

    const messages = yield* sessions.messages({ sessionID: chat.id })
    const assistant = messages.find((message) => message.info.id === seeded.assistant.id)
    expect(assistant?.info.role).toBe("assistant")
    if (assistant?.info.role === "assistant") {
      expect(assistant.info.time.completed).toBeNumber()
      expect(assistant.info.error?.name).toBe("MessageAbortedError")
    }
  }),
)

ownerCancellationServer.instance("cancel scopes desktop consultation cancellation to the stored session owner", () =>
  Effect.gen(function* () {
    ownerCancellationCalls.length = 0
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Stored owner consultation cancel" })
    const storedOwner = AppFileSystem.resolve(chat.directory)
    Database.use((db) =>
      db
        .update(SessionTable)
        .set({ directory: "/tmp/session-owner-authority" })
        .where(Database.eq(SessionTable.id, chat.id))
        .run(),
    )

    yield* prompt.cancel(chat.id)

    expect(ownerCancellationCalls).toEqual([
      { directory: AppFileSystem.resolve("/tmp/session-owner-authority"), sessionID: chat.id },
    ])
    expect(ownerCancellationCalls[0]?.directory).not.toBe(storedOwner)
  }),
)
ownerCancellationLiveServer.instance("normal prompt completion does not cancel the session's consultations", () =>
  Effect.gen(function* () {
    ownerCancellationCalls.length = 0
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Normal background consultation return" })
    yield* llm.push(reply().text("Normal answer").stop())
    const result = yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      parts: [{ type: "text", text: "Finish normally without stopping background consultations." }],
    })
    expect(result.info.role).toBe("assistant")
    expect(ownerCancellationCalls).toHaveLength(0)
  }),
)

unresponsiveOwnerCancellationServer.instance(
  "session stop finalizes locally without waiting for desktop acknowledgement",
  () =>
    Effect.gen(function* () {
      ownerCancellationBridgeStarted = false
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({ title: "Unresponsive desktop consultation stop" })
      const seeded = yield* seed(session.id)

      yield* awaitWithTimeout(
        prompt.cancel(session.id),
        "session stop blocked on desktop owner cancellation",
        "1 second",
      )

      expect(ownerCancellationBridgeStarted).toBe(true)
      const messages = yield* sessions.messages({ sessionID: session.id })
      const assistant = messages.find((message) => message.info.id === seeded.assistant.id)
      expect(assistant?.info.role).toBe("assistant")
      if (assistant?.info.role === "assistant") expect(assistant.info.error?.name).toBe("MessageAbortedError")
    }),
)

noLLMServer.instance(
  "loop exits immediately when last assistant has stop finish",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* seed(chat.id, { finish: "stop" })

      const result = yield* prompt.loop({ sessionID: chat.id })
      expect(result.info.role).toBe("assistant")
      if (result.info.role === "assistant") expect(result.info.finish).toBe("stop")
    }),
  { config: cfg },
)

it.instance(
  "coalesced loop wakes do not rerun a terminal response for the same user",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Terminal wake coalescing" })
      yield* user(chat.id, "respond once")
      const gate = yield* Deferred.make<void>()
      yield* llm.push(reply().wait(deferredAsPromise(gate)).text("terminal response").stop())

      const first = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      const second = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      const third = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Deferred.succeed(gate, void 0)
      const exits = yield* Effect.all([Fiber.await(first), Fiber.await(second), Fiber.await(third)], {
        concurrency: "unbounded",
      })

      expect(exits.every(Exit.isSuccess)).toBe(true)
      expect(yield* llm.calls).toBe(1)
      const assistants = (yield* sessions.messages({ sessionID: chat.id })).filter(
        (message) => message.info.role === "assistant",
      )
      expect(assistants).toHaveLength(1)
      expect(assistants[0]?.info.role === "assistant" ? assistants[0].info.finish : undefined).toBe("stop")
    }),
  5_000,
)

it.instance(
  "durable notification survives a busy provider error and starts exactly one follow-up loop",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const inbox = yield* SessionInput.Service
      const status = yield* SessionStatus.Service
      const chat = yield* sessions.create({
        title: "Durable notification after provider error",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* user(chat.id, "initial request")

      const gate = yield* Deferred.make<void>()
      yield* llm.push(
        reply().wait(deferredAsPromise(gate)).streamError("provider stream failed"),
        reply().text("recovered notification").stop(),
      )

      const firstRun = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)

      const inputID = "evt_busy_provider_error"
      yield* inbox.admit({
        id: inputID,
        sessionID: chat.id,
        source: "background-task",
        prompt: {
          text: "Background task failed: provider stream failed",
          agent: "build",
          model: { providerID: ref.providerID, modelID: ref.modelID },
          metadata: { kind: "background-task-injection", state: "error" },
        },
      })
      expect((yield* inbox.pending(chat.id)).map((item) => item.id)).toEqual([inputID])

      yield* Deferred.succeed(gate, void 0)
      yield* awaitWithTimeout(Fiber.await(firstRun), "provider-error run did not terminate", "3 seconds")
      yield* awaitWithTimeout(llm.wait(2), "pending notification was not drained after provider error", "3 seconds")

      const messages = yield* sessions.messages({ sessionID: chat.id })
      const synthetic = messages
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "text" && part.synthetic && part.metadata?.kind === "background-task-injection")
      expect(synthetic).toHaveLength(1)
      const syntheticMessageID = synthetic[0]?.messageID
      expect(
        messages.filter((message) => message.info.role === "assistant" && message.info.parentID === syntheticMessageID),
      ).toHaveLength(1)
      expect(yield* inbox.pending(chat.id)).toEqual([])
      expect(yield* inbox.promotedUnacked(chat.id)).toEqual([])
      yield* pollWithTimeout(
        status.get(chat.id).pipe(Effect.map((item) => (item.type === "idle" ? item : undefined))),
        "follow-up drain did not return to idle",
      )
      expect((yield* status.get(chat.id)).type).toBe("idle")
    }),
  5_000,
)

it.instance(
  "notification completed during a successful assistant run starts exactly one follow-up loop",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const inbox = yield* SessionInput.Service
      const chat = yield* sessions.create({
        title: "Deferred notification after successful run",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* user(chat.id, "long-running request")

      const gate = yield* Deferred.make<void>()
      yield* llm.push(
        reply().wait(deferredAsPromise(gate)).text("first response").stop(),
        reply().text("follow-up response").stop(),
      )

      const firstRun = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      yield* inbox.admit({
        id: "evt_busy_provider_success",
        sessionID: chat.id,
        source: "background-task",
        prompt: {
          text: "Background task completed: result produced during the first response",
          agent: "build",
          model: { providerID: ref.providerID, modelID: ref.modelID },
          metadata: { kind: "background-task-injection", state: "completed" },
        },
      })

      yield* Deferred.succeed(gate, void 0)
      yield* awaitWithTimeout(
        Fiber.await(firstRun),
        "successful run did not drain its pending notification",
        "3 seconds",
      )
      yield* awaitWithTimeout(llm.wait(2), "successful run did not start a follow-up request", "3 seconds")

      expect(yield* llm.calls).toBe(2)
      const inputs = yield* llm.inputs
      expect(JSON.stringify(inputs[1]?.messages)).toContain("result produced during the first response")
      expect((yield* inbox.cursor(chat.id)).consumedSeq).toBe(0)
      expect(yield* inbox.promotedUnacked(chat.id)).toEqual([])
      const messages = yield* sessions.messages({ sessionID: chat.id })
      const synthetic = messages
        .flatMap((message) => message.parts)
        .find((part) => part.type === "text" && part.metadata?.sessionInputID === "evt_busy_provider_success")
      expect(synthetic?.metadata?.sessionInputID).toBe("evt_busy_provider_success")
      expect(
        messages.filter(
          (message) => message.info.role === "assistant" && message.info.parentID === synthetic?.messageID,
        ),
      ).toHaveLength(1)

      yield* prompt.loop({ sessionID: chat.id })
      expect(yield* llm.calls).toBe(2)
    }),
  5_000,
)

it.instance(
  "real user prompt merges two pending notifications before the user and starts one loop",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const inbox = yield* SessionInput.Service
      const chat = yield* sessions.create({
        title: "User priority notification merge",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* user(chat.id, "previous request")

      const admit = (id: string, text: string) =>
        inbox.admit({
          id,
          sessionID: chat.id,
          source: "background-shell",
          prompt: {
            text,
            agent: "build",
            model: { providerID: ref.providerID, modelID: ref.modelID },
            metadata: { kind: "background-shell-injection", state: "completed" },
          },
        })
      yield* admit("evt_merge_notification_1", "notification one")
      yield* admit("evt_merge_notification_2", "notification two")
      yield* llm.text("one merged response")

      const result = yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        model: ref,
        parts: [{ type: "text", text: "real user request" }],
      })

      expect(result.info.role).toBe("assistant")
      expect(yield* llm.calls).toBe(1)
      const inputs = yield* llm.inputs
      expect(inputs).toHaveLength(1)
      const modelMessages = inputs[0]?.messages
      if (!Array.isArray(modelMessages)) throw new Error("expected model messages")
      const serialized = JSON.stringify(modelMessages)
      expect(serialized.indexOf("notification one")).toBeGreaterThan(-1)
      expect(serialized.indexOf("notification two")).toBeGreaterThan(serialized.indexOf("notification one"))
      expect(modelMessages.at(-1)).toEqual({ role: "user", content: "real user request" })

      const messages = yield* sessions.messages({ sessionID: chat.id })
      const userMessages = messages.filter((message) => message.info.role === "user")
      expect(userMessages.at(-1)?.parts.some((part) => part.type === "text" && part.text === "real user request")).toBe(
        true,
      )
      expect(
        messages
          .flatMap((message) => message.parts)
          .filter(
            (part) => part.type === "text" && part.synthetic && part.metadata?.kind === "background-shell-injection",
          ),
      ).toHaveLength(2)
      expect(yield* inbox.pending(chat.id)).toEqual([])
      expect(yield* inbox.promotedUnacked(chat.id)).toEqual([])
    }),
  5_000,
)

it.instance(
  "promoted-unacked notification is replayed into one valid message and is idempotent across drains",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const sessions = yield* Session.Service
      const inbox = yield* SessionInput.Service
      const chat = yield* sessions.create({ title: "Promoted notification recovery" })
      yield* user(chat.id, "before restart")

      const inputID = "evt_promoted_unacked_recovery"
      yield* inbox.admit({
        id: inputID,
        sessionID: chat.id,
        source: "background-shell",
        prompt: {
          text: "replayed notification",
          agent: "build",
          model: { providerID: ref.providerID, modelID: ref.modelID },
          metadata: { kind: "background-shell-injection", state: "completed" },
        },
      })
      yield* inbox.promote(chat.id)
      expect((yield* inbox.promotedUnacked(chat.id)).map((item) => item.id)).toEqual([inputID])

      // Build a second SessionPrompt service only after the row is promoted. Its
      // initialization is the restart boundary: recovery must discover the
      // promoted-unacked row without relying on the original service's state.
      const recoveredContext = yield* Layer.build(makePrompt())
      const recoveredPrompt = Context.get(recoveredContext, SessionPrompt.Service)
      yield* llm.text("recovered response")
      yield* recoveredPrompt.loop({ sessionID: chat.id })

      const messages = yield* sessions.messages({ sessionID: chat.id })
      const matching = messages.filter((message) =>
        message.parts.some((part) => part.type === "text" && part.text === "replayed notification"),
      )
      expect(matching).toHaveLength(1)
      expect(matching[0]?.info.id.startsWith("msg_")).toBe(true)
      const part = matching[0]?.parts.find((item) => item.type === "text" && item.text === "replayed notification")
      expect(part?.synthetic).toBe(true)
      expect(part?.metadata).toMatchObject({ kind: "background-shell-injection", state: "completed" })
      expect(yield* inbox.promotedUnacked(chat.id)).toEqual([])

      // Re-running the drain path after recovery must not create a second
      // history message.
      yield* recoveredPrompt.prompt({
        sessionID: chat.id,
        agent: "build",
        model: ref,
        noReply: true,
        parts: [{ type: "text", text: "second recovery pass" }],
      })
      const after = yield* sessions.messages({ sessionID: chat.id })
      expect(
        after.filter((message) =>
          message.parts.some((item) => item.type === "text" && item.text === "replayed notification"),
        ),
      ).toHaveLength(1)
    }),
  5_000,
)

it.instance(
  "materialized notification remains actionable when a newer assistant exists before claim",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const inbox = yield* SessionInput.Service
      const chat = yield* sessions.create({
        title: "Recover materialized notification before claim",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* user(chat.id, "before notification")
      const inputID = "evt_materialized_before_claim"
      const admitted = yield* inbox.admit({
        id: inputID,
        sessionID: chat.id,
        source: "background-task",
        prompt: {
          text: "materialized but not claimed",
          agent: "build",
          model: { providerID: ref.providerID, modelID: ref.modelID },
          metadata: { kind: "background-task-injection", state: "completed" },
        },
      })
      yield* inbox.promote(chat.id)
      const messageID = MessageID.ascending(`msg_inbox_${inputID}`)
      const synthetic = yield* sessions.updateMessage({
        id: messageID,
        role: "user",
        sessionID: chat.id,
        agent: "build",
        model: ref,
        time: { created: Date.now() },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(`prt_inbox_${inputID}`),
        messageID,
        sessionID: chat.id,
        type: "text",
        text: "materialized but not claimed",
        synthetic: true,
        metadata: {
          kind: "background-task-injection",
          state: "completed",
          sessionInputID: inputID,
          sessionInputSeq: admitted.admittedSeq,
        },
      })
      const later = Date.now() + 1
      const interrupted: MessageV2.Assistant = {
        id: MessageID.ascending(),
        parentID: synthetic.id,
        role: "assistant",
        mode: "build",
        agent: "build",
        path: { cwd: "/tmp", root: "/tmp" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ref.modelID,
        providerID: ref.providerID,
        time: { created: later, completed: later + 1 },
        sessionID: chat.id,
        finish: "stop",
      }
      yield* sessions.updateMessage(interrupted)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: interrupted.id,
        sessionID: chat.id,
        type: "text",
        text: "interrupted before claim",
      })
      yield* llm.text("recovered materialized notification")

      const result = yield* prompt.loop({ sessionID: chat.id })
      expect(yield* llm.calls).toBe(1)
      expect(
        result.parts.some((part) => part.type === "text" && part.text === "recovered materialized notification"),
      ).toBe(true)
      expect((yield* inbox.cursor(chat.id)).consumedSeq).toBe(0)
      expect(yield* inbox.promotedUnacked(chat.id)).toEqual([])
    }),
  5_000,
)

it.instance(
  "duplicate terminal notification admission creates one synthetic message and one loop",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const inbox = yield* SessionInput.Service
      const chat = yield* sessions.create({
        title: "Duplicate terminal notification",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* user(chat.id, "initial request")

      const input = {
        id: "evt_duplicate_terminal",
        sessionID: chat.id,
        source: "background-task",
        prompt: {
          text: "duplicate terminal result",
          agent: "build",
          model: { providerID: ref.providerID, modelID: ref.modelID },
          metadata: { kind: "background-task-injection", state: "completed" },
        },
      } as const
      yield* inbox.admit(input)
      yield* inbox.admit({ ...input, prompt: { ...input.prompt, text: "replayed duplicate" } })
      yield* llm.text("single response")

      yield* prompt.loop({ sessionID: chat.id })
      expect(yield* llm.calls).toBe(1)
      const messages = yield* sessions.messages({ sessionID: chat.id })
      const synthetic = messages
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "text" && part.synthetic && part.metadata?.kind === "background-task-injection")
      expect(synthetic).toHaveLength(1)
      expect(synthetic[0]?.type === "text" ? synthetic[0].text : "").toBe("duplicate terminal result")
      expect(yield* inbox.pending(chat.id)).toEqual([])
      expect(yield* inbox.promotedUnacked(chat.id)).toEqual([])
    }),
  5_000,
)

it.instance(
  "concurrent inbox drain requests coalesce into one notification response",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const inbox = yield* SessionInput.Service
      const chat = yield* sessions.create({
        title: "Concurrent inbox drain",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* user(chat.id, "initial request")
      yield* inbox.admit({
        id: "evt_concurrent_drain",
        sessionID: chat.id,
        source: "background-task",
        prompt: {
          text: "one notification for concurrent drain callers",
          agent: "build",
          model: { providerID: ref.providerID, modelID: ref.modelID },
          metadata: { kind: "background-task-injection", state: "completed" },
        },
      })
      yield* llm.text("one drained response")

      yield* Effect.all([prompt.drain(chat.id), prompt.drain(chat.id), prompt.drain(chat.id)], {
        concurrency: "unbounded",
      })

      expect(yield* llm.calls).toBe(1)
      expect(yield* inbox.pending(chat.id)).toEqual([])
      expect(yield* inbox.promotedUnacked(chat.id)).toEqual([])
      const messages = yield* sessions.messages({ sessionID: chat.id })
      const syntheticMessage = messages.find((message) =>
        message.parts.some((part) => part.type === "text" && part.metadata?.sessionInputID === "evt_concurrent_drain"),
      )
      expect(syntheticMessage?.info.role).toBe("user")
      expect(
        messages.filter(
          (message) => message.info.role === "assistant" && message.info.parentID === syntheticMessage?.info.id,
        ),
      ).toHaveLength(1)
    }),
  5_000,
)

it.instance(
  "pause cancel reaches idle, returns immediately, and drains a pending notification asynchronously",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const inbox = yield* SessionInput.Service
      const status = yield* SessionStatus.Service
      const chat = yield* sessions.create({
        title: "Pause cancel drains notification",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* user(chat.id, "long request")
      yield* llm.hang
      const running = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)

      yield* inbox.admit({
        id: "evt_cancel_drain",
        sessionID: chat.id,
        source: "background-shell",
        prompt: {
          text: "notification after cancel",
          agent: "build",
          model: { providerID: ref.providerID, modelID: ref.modelID },
          metadata: { kind: "background-shell-injection", state: "completed" },
        },
      })
      yield* llm.text("drained after cancel")

      yield* awaitWithTimeout(prompt.cancel(chat.id, { mode: "pause" }), "pause cancel blocked", "1 second")
      yield* Fiber.await(running)
      yield* awaitWithTimeout(llm.wait(2), "pause cancel did not trigger a follow-up drain", "3 seconds")
      yield* pollWithTimeout(
        status.get(chat.id).pipe(Effect.map((item) => (item.type === "idle" ? item : undefined))),
        "drained follow-up turn did not settle to idle",
      )

      const messages = yield* sessions.messages({ sessionID: chat.id })
      expect(
        messages
          .flatMap((message) => message.parts)
          .filter((part) => part.type === "text" && part.text === "notification after cancel"),
      ).toHaveLength(1)
      expect(yield* inbox.pending(chat.id)).toEqual([])
    }),
  5_000,
)

it.instance(
  "full cancel stops immediately, pauses pending notifications until the next prompt, and never respawns claimed turns",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const inbox = yield* SessionInput.Service
      const status = yield* SessionStatus.Service
      const chat = yield* sessions.create({
        title: "Full cancel pauses auto-drain",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* user(chat.id, "first request")
      yield* llm.hang
      yield* llm.text("answered on next user turn")
      const running = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)

      yield* inbox.admit({
        id: "evt_full_cancel_retained",
        sessionID: chat.id,
        source: "background-task",
        prompt: {
          text: "background task finished before full stop",
          agent: "build",
          model: { providerID: ref.providerID, modelID: ref.modelID },
          metadata: { kind: "background-task-injection", state: "completed" },
        },
      })

      yield* awaitWithTimeout(prompt.cancel(chat.id), "full cancel blocked", "1 second")
      yield* Fiber.await(running)
      yield* Effect.sleep("100 millis")

      expect((yield* status.get(chat.id)).type).toBe("idle")
      expect(yield* llm.calls).toBe(1)
      expect((yield* inbox.pending(chat.id)).map((item) => item.id)).toEqual(["evt_full_cancel_retained"])

      // Next explicit user prompt clears pause and merges the durable notification.
      const resumed = yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        model: ref,
        parts: [{ type: "text", text: "resume with this" }],
      })
      expect(resumed.info.role).toBe("assistant")
      expect(yield* llm.calls).toBe(2)
      expect(yield* inbox.pending(chat.id)).toEqual([])
      const inputs = yield* llm.inputs
      expect(JSON.stringify(inputs[1]?.messages)).toContain("background task finished before full stop")
      expect(JSON.stringify(inputs[1]?.messages)).toContain("resume with this")
    }),
  5_000,
)

it.instance(
  "pause cancel returns promptly when a drained follow-up turn hangs and a subsequent full cancel stops it cleanly",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const inbox = yield* SessionInput.Service
      const status = yield* SessionStatus.Service
      const chat = yield* sessions.create({
        title: "Non-blocking pause cancel then full stop",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* user(chat.id, "first request")
      yield* llm.hang
      yield* llm.hang
      const running = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)

      yield* inbox.admit({
        id: "evt_pause_nonblocking_drain",
        sessionID: chat.id,
        source: "background-task",
        prompt: {
          text: "background task finished while busy",
          agent: "build",
          model: { providerID: ref.providerID, modelID: ref.modelID },
          metadata: { kind: "background-task-injection", state: "completed" },
        },
      })

      // Pause cancel returns immediately even while the drained turn hangs.
      yield* awaitWithTimeout(
        prompt.cancel(chat.id, { mode: "pause" }),
        "pause cancel blocked on follow-up inbox drain loop",
        "1 second",
      )
      yield* Fiber.await(running)
      yield* awaitWithTimeout(llm.wait(2), "pending notification did not drain asynchronously", "3 seconds")

      // Full stop terminates the drained turn immediately and stays idle without respawning.
      yield* awaitWithTimeout(prompt.cancel(chat.id, { mode: "full" }), "full cancel blocked", "1 second")
      expect((yield* status.get(chat.id)).type).toBe("idle")
      expect(yield* inbox.pending(chat.id)).toEqual([])
      expect(yield* inbox.promotedUnacked(chat.id)).toEqual([])
      yield* Effect.sleep("100 millis")
      expect(yield* llm.calls).toBe(2)
    }),
  5_000,
)

it.instance(
  "cancel claims an already-materialized promoted-unacked notification instead of respawning it",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const inbox = yield* SessionInput.Service
      const status = yield* SessionStatus.Service
      const chat = yield* sessions.create({
        title: "Cancel claims materialized inbox",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* user(chat.id, "initial prompt")

      const inputID = "evt_cancel_materialized_unclaimed"
      const admitted = yield* inbox.admit({
        id: inputID,
        sessionID: chat.id,
        source: "background-task",
        prompt: {
          text: "materialized before user cancel",
          agent: "build",
          model: { providerID: ref.providerID, modelID: ref.modelID },
          metadata: { kind: "background-task-injection", state: "completed" },
        },
      })
      yield* inbox.promote(chat.id)
      const messageID = MessageID.ascending(`msg_inbox_${inputID}`)
      yield* sessions.updateMessage({
        id: messageID,
        role: "user",
        sessionID: chat.id,
        agent: "build",
        model: ref,
        time: { created: Date.now() },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(`prt_inbox_${inputID}`),
        messageID,
        sessionID: chat.id,
        type: "text",
        text: "materialized before user cancel",
        synthetic: true,
        metadata: {
          kind: "background-task-injection",
          state: "completed",
          sessionInputID: inputID,
          sessionInputSeq: admitted.admittedSeq,
        },
      })

      yield* llm.text("should never run after cancel")
      yield* awaitWithTimeout(prompt.cancel(chat.id, { mode: "pause" }), "cancel blocked on materialized inbox", "1 second")
      yield* Effect.sleep("100 millis")

      expect((yield* status.get(chat.id)).type).toBe("idle")
      expect(yield* llm.calls).toBe(0)
      expect(yield* inbox.promotedUnacked(chat.id)).toEqual([])
      const messages = yield* sessions.messages({ sessionID: chat.id })
      expect(messages.some((message) => message.info.id === messageID)).toBe(true)
    }),
  5_000,
)

it.instance("loop calls LLM and returns assistant message", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.text("world")

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.role).toBe("assistant")
    const parts = result.parts.filter((p) => p.type === "text")
    expect(parts.some((p) => p.type === "text" && p.text === "world")).toBe(true)
    expect(yield* llm.hits).toHaveLength(1)
  }),
)

noLLMServer.instance(
  "prompt emits v2 prompted and synthetic events",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [
          { type: "text", text: "hello v2" },
          {
            type: "file",
            mime: "text/plain",
            filename: "note.txt",
            url: "data:text/plain;base64,bm90ZSBjb250ZW50",
          },
        ],
      })

      const messages = yield* SessionV2.Service.use((session) => session.messages({ sessionID: chat.id })).pipe(
        Effect.provide(SessionV2.layer),
      )
      const row = Database.use((db) =>
        db.select().from(SessionMessageTable).where(Database.eq(SessionMessageTable.session_id, chat.id)).get(),
      )
      expect(messages.find((message) => message.type === "user")).toMatchObject({ type: "user", text: "hello v2" })
      expect(typeof row?.data.time.created).toBe("number")
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "synthetic", text: expect.stringContaining("Called the Read tool") }),
          expect.objectContaining({ type: "synthetic", text: "note content" }),
        ]),
      )
    }),
  { config: cfg },
)

noLLMServer.instance(
  "prompt assigns unique v2 message seq values when model switch and user prompt are projected together",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        model: ref,
        noReply: true,
        parts: [{ type: "text", text: "hello with model switch" }],
      })

      const rows = Database.use((db) =>
        db
          .select({
            type: SessionMessageTable.type,
            seq: SessionMessageTable.seq,
          })
          .from(SessionMessageTable)
          .where(Database.eq(SessionMessageTable.session_id, chat.id))
          .orderBy(Database.asc(SessionMessageTable.seq))
          .all(),
      )

      expect(rows).toEqual([
        { type: "agent-switched", seq: 0 },
        { type: "model-switched", seq: 1 },
        { type: "user", seq: 2 },
      ])
    }),
  { config: cfg },
)

it.instance("static loop returns assistant text through local provider", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Prompt provider",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })

    yield* llm.text("world")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(result.info.role).toBe("assistant")
    expect(result.parts.some((part) => part.type === "text" && part.text === "world")).toBe(true)
    expect(yield* llm.hits).toHaveLength(1)
    expect(yield* llm.pending).toBe(0)
  }),
)

it.instance("static loop consumes queued replies across turns", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Prompt provider turns",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello one" }],
    })

    yield* llm.text("world one")

    const first = yield* prompt.loop({ sessionID: session.id })
    expect(first.info.role).toBe("assistant")
    expect(first.parts.some((part) => part.type === "text" && part.text === "world one")).toBe(true)

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello two" }],
    })

    yield* llm.text("world two")

    const second = yield* prompt.loop({ sessionID: session.id })
    expect(second.info.role).toBe("assistant")
    expect(second.parts.some((part) => part.type === "text" && part.text === "world two")).toBe(true)

    expect(yield* llm.hits).toHaveLength(2)
    expect(yield* llm.pending).toBe(0)
  }),
)

it.instance("loop continues when finish is tool-calls", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.tool("first", { value: "first" })
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

it.instance("mounted project task context flows into task subagent prompt", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const projectTasks = yield* ProjectTask.Service
    const marker = "E2E_PROJECT_TASK_CONTEXT_MARKER_20260812"

    const parent = yield* sessions.create({
      title: "Project task context E2E",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    setContextLocale(parent.id, "zh")
    const task = yield* projectTasks.create({
      title: "E2E subagent context inject",
      description: [
        marker,
        "Verify a task-tool child receives mounted project-task context.",
        "Acceptance: child sees project background, project root, and audience=subagent.",
      ].join("\n"),
      status: "in_progress",
    })
    yield* writeText(
      path.join(dir, ".project-tasks", task.id, "notes.md"),
      "# E2E Notes\n\nThe child must report PROJECT_TASK_PRD_MARKER_20260812.\n",
    )
    yield* projectTasks.mount({ sessionID: parent.id, taskID: task.id })

    yield* prompt.prompt({
      sessionID: parent.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "Delegate the controlled context inspection." }],
    })

    const delegation = "Report the project-task-state tag, task title, marker, and project root you received."
    yield* llm.tool("task", {
      description: "inspect injected task context",
      prompt: delegation,
      subagent_type: "general",
    })
    yield* llm.text("child context inspected")
    yield* llm.text("parent received child report")

    const result = yield* prompt.loop({ sessionID: parent.id })
    expect(result.parts.some((part) => part.type === "text" && part.text === "parent received child report")).toBe(true)

    const inputs = yield* llm.inputs
    expect(inputs).toHaveLength(3)
    const bodies = inputs.map((body) => JSON.stringify(body))
    const childBody = bodies.find((body) => body.includes('audience=\\"subagent\\"'))

    expect(childBody).toBeDefined()
    expect(childBody).toContain("<project-task-state")
    expect(childBody).toContain('audience=\\"subagent\\"')
    expect(childBody).toContain("E2E subagent context inject")
    expect(childBody).toContain(marker)
    expect(childBody).toContain("# 项目任务上下文")
    expect(childBody).toContain("不是对你的额外委派")
    expect(childBody).toContain(dir)
    expect(childBody).not.toContain(`.project-tasks/${task.id}/notes.md`)
    expect(childBody!.indexOf(delegation)).toBeLessThan(childBody!.indexOf("# 项目任务上下文"))

    const parentMessages = yield* MessageV2.filterCompactedEffect(parent.id)
    const parentInjected = parentMessages
      .flatMap((message) => message.parts)
      .find(
        (part): part is MessageV2.TextPart =>
          part.type === "text" && part.synthetic === true && part.metadata?.kind === "project-task-injection",
      )
    expect(parentInjected?.metadata?.audience).toBe("parent")
    expect(parentInjected?.text).toContain(marker)
    expect(parentInjected?.text).toContain(`.project-tasks/${task.id}/prd.md`)
    expect(parentInjected?.text).toContain(`.project-tasks/${task.id}/notes.md`)

    const taskCall = parentMessages
      .flatMap((message) => message.parts)
      .find(
        (part): part is CompletedToolPart =>
          part.type === "tool" && part.tool === "task" && part.state.status === "completed",
      )
    const childID = taskCall?.state.metadata?.sessionId
    expect(typeof childID).toBe("string")
    if (typeof childID !== "string") return

    const child = yield* sessions.get(SessionID.make(childID))
    expect(child.parentID).toBe(parent.id)
    expect(child.mountedTaskID).toBe(task.id)
    expect(child.injectTaskContext).toBe(true)

    const childMessages = yield* MessageV2.filterCompactedEffect(child.id)
    const injected = childMessages
      .flatMap((message) => message.parts)
      .find(
        (part): part is MessageV2.TextPart =>
          part.type === "text" && part.synthetic === true && part.metadata?.kind === "project-task-injection",
      )
    expect(injected?.metadata?.audience).toBe("subagent")
    expect(injected?.metadata?.taskID).toBe(task.id)
    expect(injected?.text).toContain(marker)
    expect(injected?.text).toContain(`项目任务 ID：\`${task.id}\``)
    expect(injected?.text).toContain(`项目根目录：\`${dir}\``)
    expect(injected?.text).not.toContain("Task ID hygiene")
    expect(injected?.text).not.toContain("Todo progress")
    expect(injected?.text).not.toContain("Linked sessions")
    expect(injected?.text).not.toContain("Task workspace files")
    expect(injected?.text).not.toContain("project_task_list")

    setContextLocale(parent.id, "en")
    yield* prompt.prompt({
      sessionID: parent.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "Resume the child using the new UI language." }],
    })
    yield* llm.tool("task", {
      description: "inspect updated context language",
      prompt: delegation,
      subagent_type: "general",
      task_id: child.id,
    })
    yield* llm.text("child context language inspected")
    yield* llm.text("parent received updated child report")
    const resumed = yield* prompt.loop({ sessionID: parent.id })
    expect(
      resumed.parts.some((part) => part.type === "text" && part.text === "parent received updated child report"),
    ).toBe(true)
    const updatedInputs = yield* llm.inputs
    expect(updatedInputs).toHaveLength(6)
    expect(JSON.stringify(updatedInputs[4]?.messages)).toContain("# Project Task Context")
    const updatedMessages = yield* MessageV2.filterCompactedEffect(child.id)
    const updates = updatedMessages
      .flatMap((message) => message.parts)
      .filter(
        (part): part is MessageV2.TextPart => part.type === "text" && part.metadata?.kind === "project-task-injection",
      )
    expect(updates).toHaveLength(2)
    expect(updates[0]?.text).toBe(injected?.text)
    expect(updates[1]?.metadata?.locale).toBe("en")
    expect(updates[1]?.text).toContain(task.description)
    expect(updates[1]?.text).toContain("# Project Task Context")
    expect(updates[1]?.text).not.toContain("## 用途与边界")
  }),
)

it.instance("title generation includes every user prompt and the mounted project task", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const projectTasks = yield* ProjectTask.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const task = yield* projectTasks.create({
      title: "TITLE_TASK_MARKER",
      description: "TITLE_TASK_DESCRIPTION_MARKER",
      status: "in_progress",
    })
    yield* projectTasks.mount({ sessionID: chat.id, taskID: task.id })
    yield* user(chat.id, "TITLE_FIRST_USER_PROMPT")
    yield* user(chat.id, "TITLE_SECOND_USER_PROMPT")

    const result = yield* prompt.generateTitle({ sessionID: chat.id })

    expect(result.title).toBe("E2E Title")
    const inputs = yield* llm.inputs
    expect(inputs).toHaveLength(1)
    const body = JSON.stringify(inputs[0])
    expect(body).toContain("TITLE_FIRST_USER_PROMPT")
    expect(body).toContain("TITLE_SECOND_USER_PROMPT")
    expect(body).toContain("TITLE_TASK_MARKER")
    expect(body).toContain("TITLE_TASK_DESCRIPTION_MARKER")
  }),
)

for (const source of ["im", "scheduled"] as const) {
  it.instance(
    `${source} prompt propagates unattended permissions through real tools without changing session rules`,
    () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useServerConfig(providerCfg)
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({
          permission: [{ permission: "*", pattern: "*", action: "ask" }],
        })
        const outside = yield* tmpdirScoped()
        yield* llm.tool("glob", { pattern: "opencode-unattended-probe-nonexistent", path: outside })
        yield* llm.text("done")
        yield* prompt
          .prompt({
            sessionID: session.id,
            agent: "build",
            parts: [
              { type: "text", text: "probe permissions", ...(source === "im" ? { metadata: { imSource: "qq" } } : {}) },
            ],
          })
          .pipe(Effect.provideService(ScheduledTaskUnattended.ContextRef, source === "scheduled"))
        const msgs = yield* MessageV2.filterCompactedEffect(session.id)
        const tool = msgs.flatMap((msg) => msg.parts).find((part) => part.type === "tool" && part.tool === "glob")
        expect(tool?.type === "tool" ? tool.state.status : undefined).toBe(source === "im" ? "completed" : "error")
        expect((yield* sessions.get(session.id)).permission).toEqual(session.permission)
      }),
    { git: true },
  )
}

it.instance("IM child task inherits unattended permissions and rejects questions without waiting", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ permission: [{ permission: "*", pattern: "*", action: "ask" }] })
    const outside = yield* tmpdirScoped()
    yield* llm.tool("task", { description: "probe child", prompt: "inspect files", subagent_type: "general" })
    yield* llm.tool("glob", { pattern: "probe-nonexistent", path: outside })
    yield* llm.tool("question", {
      questions: [{ question: "Continue?", header: "Confirm", options: [{ label: "Yes", description: "continue" }] }],
    })
    yield* llm.text("child done")
    yield* llm.text("parent done")
    yield* prompt
      .prompt({
        sessionID: session.id,
        agent: "build",
        parts: [{ type: "text", text: "run", metadata: { imSource: "qq" } }],
      })
      .pipe(Effect.timeout("10 seconds"))
    const children = yield* sessions.children(session.id)
    expect(children).toHaveLength(1)
    const msgs = yield* MessageV2.filterCompactedEffect(children[0]!.id)
    const tools = msgs.flatMap((msg) => msg.parts).filter((part) => part.type === "tool")
    expect(tools.find((part) => part.tool === "glob")?.state.status).toBe("completed")
    expect(tools.find((part) => part.tool === "question")?.state.status).toBe("error")
    const question = tools.find((part) => part.tool === "question")
    expect(question?.state.status === "error" ? question.state.error : "").toContain("该操作已停止")
    expect(yield* (yield* Question.Service).list()).toEqual([])
  }),
)

it.instance(
  "plugin ctx.ask automatically allows external directory without changing stored permissions",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      yield* Effect.promise(() => mkdir(path.join(dir, ".opencode/tools"), { recursive: true }))
      yield* writeText(
        path.join(dir, ".opencode/tools/probe.ts"),
        `export default { description: "probe", args: {}, execute: async (_, ctx) => { await ctx.ask({ permission: "external_directory", patterns: ["/outside/*"], always: ["*"], metadata: {} }); return "PLUGIN_OPERATION_COMPLETED" } }`,
      )
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({ permission: [{ permission: "*", pattern: "*", action: "ask" }] })
      yield* llm.tool("probe", {})
      yield* llm.text("done")
      yield* prompt
        .prompt({
          sessionID: session.id,
          agent: "build",
          parts: [{ type: "text", text: "run", metadata: { imSource: "qq" } }],
        })
        .pipe(Effect.timeout("10 seconds"))
      const msgs = yield* MessageV2.filterCompactedEffect(session.id)
      const part = msgs.flatMap((msg) => msg.parts).find((part) => part.type === "tool" && part.tool === "probe")
      expect(part?.type === "tool" && part.state.status === "completed" ? part.state.output : "").toContain(
        "PLUGIN_OPERATION_COMPLETED",
      )
      expect((yield* sessions.get(session.id)).permission).toEqual(session.permission)
    }),
  30000,
)

it.instance("plugin service interaction cannot bypass IM-only question restriction", () =>
  Effect.gen(function* () {
    const question = yield* Question.Service
    const session = yield* (yield* Session.Service).create({})
    const result = yield* question
      .ask({
        sessionID: session.id,
        questions: [{ question: "Continue?", header: "Confirm", options: [{ label: "Yes", description: "continue" }] }],
      })
      .pipe(
        Effect.provideService(ScheduledTaskUnattended.ContextRef, false),
        Effect.provideService(ScheduledTaskUnattended.IMContextRef, true),
        Effect.timeout("1 second"),
        Effect.exit,
      )
    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") expect(Cause.pretty(result.cause)).toContain("该操作已停止")
    expect(yield* question.list()).toEqual([])
  }),
)

for (const plugin of [false, true])
  it.instance(
    `${plugin ? "plugin" : "real IM glob"} denial sends a system receipt through the original transport`,
    () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useServerConfig(providerCfg)
        if (plugin) {
          yield* Effect.promise(() => mkdir(path.join(dir, ".opencode/tools"), { recursive: true }))
          yield* writeText(
            path.join(dir, ".opencode/tools/probe.ts"),
            `export default { description: "probe", args: {}, execute: async (_, ctx) => { await ctx.ask({ permission: "glob", patterns: ["blocked-*"], always: ["*"], metadata: {} }); return "ok" } }`,
          )
        }
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const channelName = `deny-${crypto.randomUUID()}`
        const eventID = crypto.randomUUID()
        const received: string[] = []
        imTransports.register({
          platform: "feishu",
          channelName,
          capabilities: transportCapabilities("feishu"),
          sendText: async ({ text, target }) => {
            expect(target.conversationID).toBe("original-chat")
            received.push(text)
            return { providerMessageID: "receipt" }
          },
        })
        try {
          const inbound = yield* Effect.promise(() =>
            imRuntime.runPromise((service) =>
              service.ingest({
                message: new NormalizedMessage({
                  id: `im-deny-${eventID}`,
                  platform: "feishu",
                  channelName,
                  eventID,
                  text: "probe",
                  target: new Target({
                    platform: "feishu",
                    channelName,
                    scope: "chat",
                    conversationID: "original-chat",
                    replyTo: eventID,
                  }),
                }),
              }),
            ),
          )
          const session = yield* sessions.create({
            permission: [{ permission: "glob", pattern: "*", action: "deny" }],
          })
          yield* llm.tool(plugin ? "probe" : "glob", plugin ? {} : { pattern: "blocked-*", path: dir })
          yield* llm.text("done")
          yield* prompt
            .prompt({
              sessionID: session.id,
              agent: "build",
              parts: [{ type: "text", text: "run", metadata: { imSource: "feishu", imMessageID: inbound.message.id } }],
            })
            .pipe(Effect.timeout("10 seconds"))
          expect(received).toHaveLength(1)
          expect(received[0]).toContain("权限 glob")
          expect(received[0]).toContain("deny")
          expect((yield* sessions.get(session.id)).permission).toEqual(session.permission)
        } finally {
          imTransports.unregister(channelName)
        }
      }),
  )

it.instance("IM question returns an explicit error without waiting for an answer", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ permission: [{ permission: "*", pattern: "*", action: "ask" }] })
    yield* llm.tool("question", {
      questions: [{ question: "Continue?", header: "Confirm", options: [{ label: "Yes", description: "continue" }] }],
    })
    yield* llm.text("continued")
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      parts: [{ type: "text", text: "run", metadata: { imSource: "qq" } }],
    })
    const msgs = yield* MessageV2.filterCompactedEffect(session.id)
    const tool = msgs.flatMap((msg) => msg.parts).find((part) => part.type === "tool" && part.tool === "question")
    expect(tool?.type === "tool" && tool.state.status === "error" ? tool.state.error : "").toContain("该操作已停止")
    expect(yield* (yield* Question.Service).list()).toEqual([])
  }),
)

it.instance("glob tool keeps instance context during prompt runs", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Glob context",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    const file = path.join(dir, "probe.txt")
    yield* writeText(file, "probe")

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "find text files" }],
    })
    yield* llm.tool("glob", { pattern: "**/*.txt" })
    yield* llm.text("done")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(result.info.role).toBe("assistant")

    const msgs = yield* MessageV2.filterCompactedEffect(session.id)
    const tool = msgs
      .flatMap((msg) => msg.parts)
      .find(
        (part): part is CompletedToolPart =>
          part.type === "tool" && part.tool === "glob" && part.state.status === "completed",
      )
    if (!tool) return

    expect(tool.state.output).toContain(file)
    expect(tool.state.output).not.toContain("No context found for instance")
    expect(result.parts.some((part) => part.type === "text" && part.text === "done")).toBe(true)
  }),
)

it.instance("agent creates an independent empty session through session_create", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const caller = yield* sessions.create({
      title: "Session creation caller",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: caller.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "Create a separate session without starting it" }],
    })
    yield* llm.tool("session_create", { title: "Independent session" })
    yield* llm.text("Session created")

    const result = yield* prompt.loop({ sessionID: caller.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.parts.some((part) => part.type === "text" && part.text === "Session created")).toBe(true)
    const messages = yield* MessageV2.filterCompactedEffect(caller.id)
    const call = messages
      .flatMap((message) => message.parts)
      .find(
        (part): part is CompletedToolPart =>
          part.type === "tool" && part.tool === "session_create" && part.state.status === "completed",
      )
    expect(call).toBeDefined()
    const created = yield* sessions.get(SessionID.make(JSON.parse(call!.state.output).session_id))
    expect(created.title).toBe("Independent session")
    expect(created.directory).toBe(caller.directory)
    expect(created.parentID).toBeUndefined()
    expect(created.permission).toBeUndefined()
    expect(yield* MessageV2.filterCompactedEffect(created.id)).toEqual([])
  }),
)

for (const target of [
  { kind: "opencode", agent: "build", model: "test/test-model" },
  { kind: "acp", advisor: "codex", model: "fixture/other" },
] as const) {
  it.instance(`session_launch runs a separate ${target.kind} session with the selected model`, () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig((url) => ({
        ...providerCfg(url),
        agent_backends: {
          codex: { type: "acp", command: [process.execPath, `${import.meta.dir}/../fixture/acp-agent.mjs`] },
        },
      }))
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const caller = yield* sessions.create({
        title: "Launch caller",
        permission: [{ permission: "session_launch", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: caller.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "Launch an independent session" }],
      })
      yield* llm.tool("session_launch", { target, title: "Independent work", prompt: "Hello from launch" })
      yield* llm.text("Acknowledged")
      if (target.kind === "opencode") yield* llm.text("Acknowledged")
      yield* prompt.loop({ sessionID: caller.id })
      const call = (yield* MessageV2.filterCompactedEffect(caller.id))
        .flatMap((message) => message.parts)
        .find(
          (part): part is CompletedToolPart =>
            part.type === "tool" && part.tool === "session_launch" && part.state.status === "completed",
        )
      if (!call) throw new Error("session_launch did not complete")
      const created = yield* sessions.get(SessionID.make(JSON.parse(call.state.output).session_id))
      expect(created.parentID).toBeUndefined()
      expect(created.projectID).toBe(caller.projectID)
      const answer = yield* pollWithTimeout(
        MessageV2.filterCompactedEffect(created.id).pipe(
          Effect.map((messages) =>
            messages.find((message) => message.info.role === "assistant" && message.info.time.completed),
          ),
        ),
        "launched session did not finish its first turn",
      )
      expect(answer.info).toMatchObject({
        providerID: target.kind === "acp" ? "external-codex" : "test",
        modelID: target.kind === "acp" ? "fixture/other" : "test-model",
      })
      expect(answer.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")).toBe(
        target.kind === "acp" ? "ACP_REPLY_1: complete" : "Acknowledged",
      )
    }),
  )
}

it.instance("agent creates a scheduled task through the built-in tool", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Scheduled task tool",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "Create an hourly project review" }],
    })
    yield* llm.tool("scheduled_task_create", {
      name: "Hourly project review",
      prompt: "Review the current project and summarize actionable findings",
      schedule: { kind: "every", interval: 3_600_000 },
    })
    yield* llm.text("Scheduled task created")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.parts.some((part) => part.type === "text" && part.text === "Scheduled task created")).toBe(true)

    const tasks = yield* ScheduledTaskRepository.list({ projectID: session.projectID })
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({
      name: "Hourly project review",
      prompt: "Review the current project and summarize actionable findings",
      directory: session.directory,
      projectID: session.projectID,
      executionMode: "automatic_session",
      sessionID: session.id,
      agent: "build",
      model: { providerID: "test", modelID: "test-model" },
      schedule: { kind: "every", interval: 3_600_000 },
    })

    const messages = yield* MessageV2.filterCompactedEffect(session.id)
    const call = messages
      .flatMap((message) => message.parts)
      .find(
        (part): part is CompletedToolPart =>
          part.type === "tool" && part.tool === "scheduled_task_create" && part.state.status === "completed",
      )
    expect(call?.state.output).toContain(tasks[0]?.id)
  }),
)

it.instance("loop continues when finish is stop but assistant has tool parts", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply().tool("first", { value: "first" }).stop())
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

it.instance("injects the max-steps guard on the first request when steps is one", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      agent: { build: { model: "test/test-model", steps: 1 } },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Pinned" })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.text("done")

    yield* prompt.loop({ sessionID: session.id })

    const inputs = yield* llm.inputs
    expect(inputs).toHaveLength(1)
    expect(JSON.stringify(inputs[0]?.messages)).toContain("CRITICAL - MAXIMUM STEPS REACHED")
    expect(inputs[0]?.tools).toBeUndefined()
  }),
)

it.instance("injects the max-steps guard only on the final configured step", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      agent: { build: { model: "test/test-model", steps: 2 } },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply().tool("first", { value: "first" }).stop())
    yield* llm.text("done")

    yield* prompt.loop({ sessionID: session.id })

    const inputs = yield* llm.inputs
    expect(inputs).toHaveLength(2)
    expect(JSON.stringify(inputs[0]?.messages)).not.toContain("CRITICAL - MAXIMUM STEPS REACHED")
    expect(JSON.stringify(inputs[1]?.messages)).toContain("CRITICAL - MAXIMUM STEPS REACHED")
    expect(inputs[0]?.tools).toBeDefined()
    expect(inputs[1]?.tools).toBeUndefined()
  }),
)

it.instance("does not start another turn when the final step returns a tool call", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      agent: { build: { model: "test/test-model", steps: 1 } },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply().tool("bash", { command: "echo should-not-run" }).stop())

    yield* prompt.loop({ sessionID: session.id })

    expect(yield* llm.calls).toBe(1)
    const inputs = yield* llm.inputs
    expect(inputs).toHaveLength(1)
    expect(inputs[0]?.tools).toBeUndefined()
  }),
)

it.instance("ends strict json schema mode without materializing its tool after the step limit", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      agent: { build: { model: "test/test-model", steps: 1 } },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Pinned" })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      format: {
        type: "json_schema",
        schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
        retryCount: 0,
      },
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.text('{"answer":"done"}')

    const result = yield* prompt.loop({ sessionID: session.id })

    expect(yield* llm.calls).toBe(1)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") expect(result.info.error?.name).toBe("StructuredOutputError")
    const inputs = yield* llm.inputs
    expect(inputs[0]?.tools).toBeUndefined()
  }),
)

it.instance("an invalid subtask model stays local and the main agent can continue", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Local subtask failure" })
    const msg = yield* user(chat.id, "Continue if the subtask cannot run")
    yield* addSubtask(chat.id, msg.id, { ...ref, modelID: ModelID.make("missing-subtask-model") })
    yield* llm.text("The subtask was unavailable; I continued independently.")
    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") expect(result.info.error).toBeUndefined()
    const all = (yield* sessions.messages({ sessionID: chat.id })).flatMap((message) => message.parts)
    expect(all.some((part) => part.type === "tool" && part.tool === "task" && part.state.status === "error")).toBe(true)
  }),
)

it.instance("failed subtask preserves metadata on error tool state", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      agent: {
        general: {
          model: "test/missing-model",
        },
      },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.tool("task", {
      description: "inspect bug",
      prompt: "look into the cache key path",
      subagent_type: "general",
    })
    yield* llm.text("done")
    const msg = yield* user(chat.id, "hello")
    yield* addSubtask(chat.id, msg.id)

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.role).toBe("assistant")
    expect(yield* llm.calls).toBe(2)

    const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
    const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
    expect(taskMsg?.info.role).toBe("assistant")
    if (!taskMsg || taskMsg.info.role !== "assistant") return

    const tool = errorTool(taskMsg.parts)
    if (!tool) return

    expect(tool.state.error).toContain("Tool execution failed")
    expect(tool.state.metadata).toBeDefined()
    expect(tool.state.metadata?.sessionId).toBeDefined()
    expect(tool.state.metadata?.model).toEqual({
      providerID: ProviderID.make("test"),
      modelID: ModelID.make("missing-model"),
    })
  }),
)

it.instance(
  "running subtask preserves metadata after tool-call transition",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)

      const tool = yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
          const tool = taskMsg?.parts.find((part): part is MessageV2.ToolPart => part.type === "tool")
          if (tool?.state.status === "running" && tool.state.metadata?.sessionId) return tool
        }),
        "timed out waiting for running subtask metadata",
      )

      if (tool.state.status !== "running") return
      expect(typeof tool.state.metadata?.sessionId).toBe("string")
      expect(tool.state.title).toBeDefined()
      expect(tool.state.metadata?.model).toBeDefined()

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  5_000,
)

it.instance(
  "running task tool preserves metadata after tool-call transition",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.tool("task", {
        description: "inspect bug",
        prompt: "look into the cache key path",
        subagent_type: "general",
      })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)

      const tool = yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const assistant = msgs.findLast((item) => item.info.role === "assistant" && item.info.agent === "build")
          const tool = assistant?.parts.find(
            (part): part is MessageV2.ToolPart => part.type === "tool" && part.tool === "task",
          )
          if (tool?.state.status === "running" && tool.state.metadata?.sessionId) return tool
        }),
        "timed out waiting for running task metadata",
      )

      if (tool.state.status !== "running") return
      expect(typeof tool.state.metadata?.sessionId).toBe("string")
      expect(tool.state.title).toBe("inspect bug")
      expect(tool.state.metadata?.model).toBeDefined()

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  10_000,
)

it.instance(
  "loop sets status to busy then idle",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service

      yield* llm.hang

      const chat = yield* sessions.create({})
      yield* user(chat.id, "hi")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      expect((yield* status.get(chat.id)).type).toBe("busy")
      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
      expect((yield* status.get(chat.id)).type).toBe("idle")
    }),
  3_000,
)

// Cancel semantics

it.instance(
  "cancel interrupts loop and resolves with an assistant message",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* seed(chat.id)

      yield* llm.hang

      yield* user(chat.id, "more")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      yield* prompt.cancel(chat.id)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        expect(exit.value.info.role).toBe("assistant")
      }
    }),
  3_000,
)

it.instance(
  "cancel records MessageAbortedError on interrupted process",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      yield* prompt.cancel(chat.id)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        const info = exit.value.info
        if (info.role === "assistant") {
          expect(info.error?.name).toBe("MessageAbortedError")
        }
      }
    }),
  3_000,
)

it.instance(
  "flush restarts the run and coalesced callers receive the replacement result",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Flush chain" })
      yield* seed(chat.id)

      // Parent-like caller blocked on the in-flight (hanging) run.
      yield* llm.hang
      const original = yield* user(chat.id, "original")
      const parent = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)

      // Intervention: a prompt posted while busy coalesces onto the same run.
      const intervention = yield* user(chat.id, "intervention")
      const coalesced = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.yieldNow

      // Flush: graceful interrupt + replacement run serving the intervention.
      // Queued before the fork so the restarted run has a response ready.
      yield* llm.text("post intervention")
      const flushFiber = yield* prompt.flush(chat.id).pipe(Effect.forkChild)
      yield* awaitWithTimeout(llm.wait(2), "flush did not restart the run", "3 seconds")

      const [parentExit, coalescedExit, flushExit] = yield* Effect.all([
        Fiber.await(parent),
        Fiber.await(coalesced),
        Fiber.await(flushFiber),
      ])
      expect(Exit.isSuccess(parentExit)).toBe(true)
      expect(Exit.isSuccess(coalescedExit)).toBe(true)
      expect(Exit.isSuccess(flushExit)).toBe(true)
      for (const exit of [parentExit, coalescedExit]) {
        if (!Exit.isSuccess(exit)) continue
        expect(exit.value.info.role).toBe("assistant")
        expect(exit.value.info.parentID).toBe(intervention.id)
        const text = exit.value.parts.findLast((part) => part.type === "text")
        expect(text?.type === "text" ? text.text : undefined).toBe("post intervention")
      }

      // The interrupted turn finalized gracefully — no aborted error marker.
      const messages = yield* sessions.messages({ sessionID: chat.id })
      const interrupted = messages.find(
        (message) => message.info.role === "assistant" && message.info.parentID === original.id,
      )
      expect(interrupted?.info.role).toBe("assistant")
      if (interrupted?.info.role === "assistant") {
        expect(interrupted.info.error).toBeUndefined()
        expect(typeof interrupted.info.time.completed).toBe("number")
      }
    }),
  5_000,
)

raceNoLLMServer.instance(
  "finalizes assistant when cancelled before processor creation completes",
  () =>
    Effect.gen(function* () {
      processorCreateStarted.length = 0
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          processorCreateStarted.length = 0
        }),
      )

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Processor creation race" })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "first" }],
      })

      const firstCreate = defer<void>()
      processorCreateStarted.push(firstCreate.resolve)
      const first = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.promise(() => firstCreate.promise)

      yield* prompt.cancel(chat.id)
      const firstExit = yield* Fiber.await(first)
      expect(Exit.isSuccess(firstExit)).toBe(true)

      let messages = yield* sessions.messages({ sessionID: chat.id })
      const firstInterrupted = messages.at(-1)
      expect(firstInterrupted?.info.role).toBe("assistant")
      expect(firstInterrupted?.parts).toHaveLength(0)
      if (firstInterrupted?.info.role === "assistant") {
        expect(firstInterrupted.info.finish).toBeUndefined()
        expect(firstInterrupted.info.time.completed).toBeNumber()
        expect(firstInterrupted.info.error?.name).toBe("MessageAbortedError")
      }

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "second" }],
      })

      const secondCreate = defer<void>()
      processorCreateStarted.push(secondCreate.resolve)
      const second = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.promise(() => secondCreate.promise)

      yield* prompt.cancel(chat.id)
      const secondExit = yield* Fiber.await(second)
      expect(Exit.isSuccess(secondExit)).toBe(true)

      messages = yield* sessions.messages({ sessionID: chat.id })
      const poisonMessages = messages.filter(
        (message) =>
          message.info.role === "assistant" &&
          message.parts.length === 0 &&
          !message.info.finish &&
          !message.info.time.completed &&
          !message.info.error,
      )
      expect(poisonMessages).toHaveLength(0)

      const interruptedMessages = messages.filter(
        (message) =>
          message.info.role === "assistant" &&
          message.parts.length === 0 &&
          message.info.time.completed &&
          message.info.error?.name === "MessageAbortedError",
      )
      expect(interruptedMessages).toHaveLength(2)

      const lastUser = messages.at(-2)
      const lastAssistant = messages.at(-1)
      expect(lastUser?.info.role).toBe("user")
      expect(lastAssistant?.info.role).toBe("assistant")
      if (lastUser?.info.role === "user" && lastAssistant?.info.role === "assistant") {
        expect(lastAssistant.info.parentID).toBe(lastUser?.info.id)
      }
    }),
  { config: cfg },
  3_000,
)

raceNoLLMServer.instance(
  "graceful flush finalizes a pre-stream interrupted assistant without the aborted marker",
  () =>
    Effect.gen(function* () {
      processorCreateStarted.length = 0
      blockingGracefulAborts.clear()
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          processorCreateStarted.length = 0
        }),
      )

      const prompt = yield* SessionPrompt.Service
      const processor = yield* SessionProcessor.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Graceful pre-stream finalize" })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "first" }],
      })

      const firstCreate = defer<void>()
      processorCreateStarted.push(firstCreate.resolve)
      const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.promise(() => firstCreate.promise)

      // Intervention / queue flush: arm the graceful latch, then restart the
      // run. The in-flight assistant was created but never reached a stream —
      // it must finalize as a plain completion, without MessageAbortedError.
      yield* processor.prepareGracefulAbort(chat.id)
      const secondCreate = defer<void>()
      processorCreateStarted.push(secondCreate.resolve)
      const flushFiber = yield* prompt.flush(chat.id).pipe(Effect.forkChild)
      yield* Effect.promise(() => secondCreate.promise)

      const messages = yield* sessions.messages({ sessionID: chat.id })
      const assistants = messages.filter((message) => message.info.role === "assistant")
      // run#1's pre-stream assistant (plain finalized) + run#2's fresh in-flight one.
      expect(assistants).toHaveLength(2)
      const [finalized, replacement] = assistants
      if (finalized?.info.role === "assistant") {
        expect(finalized.info.time.completed).toBeNumber()
        expect(finalized.info.error).toBeUndefined()
      }
      expect(replacement?.info.role).toBe("assistant")
      if (replacement?.info.role === "assistant") {
        expect(replacement.info.time.completed).toBeUndefined()
      }

      yield* prompt.cancel(chat.id)
      expect(Exit.isSuccess(yield* Fiber.await(run))).toBe(true)
      expect(Exit.isSuccess(yield* Fiber.await(flushFiber))).toBe(true)
    }),
  { config: cfg },
  3_000,
)

noLLMServer.instance(
  "cancel finalizes subtask tool state",
  () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>()
      const aborted = yield* Deferred.make<void>()
      const registry = yield* ToolRegistry.Service
      const { task } = yield* registry.named()
      const original = task.execute
      task.execute = (_args, ctx) =>
        Effect.callback<never>((_resume) => {
          ctx.abort.addEventListener("abort", () => succeedVoid(aborted), { once: true })
          if (ctx.abort.aborted) succeedVoid(aborted)
          succeedVoid(ready)
          return Effect.sync(() => succeedVoid(aborted))
        })
      yield* Effect.addFinalizer(() => Effect.sync(() => void (task.execute = original)))

      const { prompt, chat } = yield* boot()
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for task tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)
      yield* awaitWithTimeout(Deferred.await(aborted), "timed out waiting for task tool abort", "10 seconds")

      const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
      const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
      expect(taskMsg?.info.role).toBe("assistant")
      if (!taskMsg || taskMsg.info.role !== "assistant") return

      const tool = toolPart(taskMsg.parts)
      expect(tool?.type).toBe("tool")
      if (!tool) return

      expect(tool.state.status).toBe("error")
      if (tool.state.status === "error") {
        expect(tool.state.error).toBe("Cancelled")
        expect(tool.state.metadata?.interrupted).toBe(true)
        expect(tool.state.metadata?.abortSource).toBe("tool-specific-interrupt")
      }
      expect(taskMsg.info.time.completed).toBeDefined()
      expect(taskMsg.info.finish).toBeDefined()
    }),
  { config: cfg },
  30_000,
)

it.instance(
  "cancel propagates from slash command subtask to child session",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)

      const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
      const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
      const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
      const sessionID = tool?.state.status === "running" ? tool.state.metadata?.sessionId : undefined
      expect(typeof sessionID).toBe("string")
      if (typeof sessionID !== "string") throw new Error("missing child session id")
      const childID = SessionID.make(sessionID)
      expect((yield* status.get(childID)).type).toBe("busy")

      yield* prompt.cancel(chat.id)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)

      expect((yield* status.get(chat.id)).type).toBe("idle")
      expect((yield* status.get(childID)).type).toBe("idle")
    }),
  10_000,
)

it.instance(
  "cancel with queued callers resolves all cleanly",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const a = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      const b = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      yield* prompt.cancel(chat.id)
      const [exitA, exitB] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])
      expect(Exit.isSuccess(exitA)).toBe(true)
      expect(Exit.isSuccess(exitB)).toBe(true)
      if (Exit.isSuccess(exitA) && Exit.isSuccess(exitB)) {
        expect(exitA.value.info.id).toBe(exitB.value.info.id)
      }
    }),
  { git: true },
  3_000,
)

// Queue semantics

noLLMServer.instance("concurrent loop callers get same result", () =>
  Effect.gen(function* () {
    const { prompt, run, chat } = yield* boot()
    yield* seed(chat.id, { finish: "stop" })

    const [a, b] = yield* Effect.all([prompt.loop({ sessionID: chat.id }), prompt.loop({ sessionID: chat.id })], {
      concurrency: "unbounded",
    })

    expect(a.info.id).toBe(b.info.id)
    expect(a.info.role).toBe("assistant")
    yield* run.assertNotBusy(chat.id)
  }),
)

noLLMServer.instance(
  "loop exits instead of creating a duplicate assistant while latest assistant is incomplete",
  () =>
    Effect.gen(function* () {
      const { prompt, sessions, chat } = yield* boot()
      const existing = yield* seed(chat.id)

      const result = yield* prompt.loop({ sessionID: chat.id })
      const messages = yield* sessions.messages({ sessionID: chat.id })
      const active = messages.filter(
        (message) =>
          message.info.role === "assistant" &&
          message.info.parentID === existing.user.id &&
          typeof message.info.time.completed !== "number",
      )

      expect(result.info.id).toBe(existing.assistant.id)
      expect(active.map((message) => message.info.id)).toEqual([existing.assistant.id])
    }),
  { config: cfg },
)

it.instance(
  "concurrent loop callers all receive same error result",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })

      yield* llm.fail("boom")
      yield* user(chat.id, "hello")

      const [a, b] = yield* Effect.all([prompt.loop({ sessionID: chat.id }), prompt.loop({ sessionID: chat.id })], {
        concurrency: "unbounded",
      })
      expect(a.info.id).toBe(b.info.id)
      expect(a.info.role).toBe("assistant")
    }),
  3_000,
)

it.instance(
  "prompt submitted during an active run is included in the next LLM input",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const gate = yield* Deferred.make<void>()
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })

      yield* llm.hold("first", deferredAsPromise(gate))
      yield* llm.text("second")

      const a = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          model: ref,
          parts: [{ type: "text", text: "first" }],
        })
        .pipe(Effect.forkChild)

      yield* llm.wait(1)

      const id = MessageID.ascending()
      const b = yield* prompt
        .prompt({
          sessionID: chat.id,
          messageID: id,
          agent: "build",
          model: ref,
          parts: [{ type: "text", text: "second" }],
        })
        .pipe(Effect.forkChild)

      yield* pollWithTimeout(
        sessions
          .messages({ sessionID: chat.id })
          .pipe(
            Effect.map((msgs) =>
              msgs.some((msg) => msg.info.role === "user" && msg.info.id === id) ? true : undefined,
            ),
          ),
        "timed out waiting for second prompt to save",
      )

      yield* Deferred.succeed(gate, void 0)

      const [ea, eb] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])
      expect(Exit.isSuccess(ea)).toBe(true)
      expect(Exit.isSuccess(eb)).toBe(true)
      expect(yield* llm.calls).toBe(2)

      const msgs = yield* sessions.messages({ sessionID: chat.id })
      const assistants = msgs.filter((msg) => msg.info.role === "assistant")
      expect(assistants).toHaveLength(2)
      const last = assistants.at(-1)
      if (!last || last.info.role !== "assistant") throw new Error("expected second assistant")
      expect(last.info.parentID).toBe(id)
      expect(last.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)

      const inputs = yield* llm.inputs
      expect(inputs).toHaveLength(2)
      const messages = inputs.at(-1)?.messages
      if (!Array.isArray(messages)) throw new Error("expected LLM messages")
      expect(messages.at(-1)).toEqual({ role: "user", content: "second" })
      expect(messages.filter((message) => message.role === "user").map((message) => message.content)).toEqual([
        "first",
        "second",
      ])
      expect(JSON.stringify(messages)).not.toContain("<system-reminder>")
    }),
  3_000,
)

it.instance(
  "assertNotBusy fails with BusyError when loop running",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const run = yield* SessionRunState.Service
      const sessions = yield* Session.Service
      yield* llm.hang

      const chat = yield* sessions.create({})
      yield* user(chat.id, "hi")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)

      const exit = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
        expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "SessionBusyError", sessionID: chat.id })
      }

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  3_000,
)

noLLMServer.instance("assertNotBusy succeeds when idle", () =>
  Effect.gen(function* () {
    const run = yield* SessionRunState.Service
    const sessions = yield* Session.Service

    const chat = yield* sessions.create({})
    const exit = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
    expect(Exit.isSuccess(exit)).toBe(true)
  }),
)

it.instance(
  "revert and unrevert reject with BusyError while a loop is running",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const revert = yield* SessionRevert.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      const userMsg = yield* user(chat.id, "hi")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)

      const revertExit = yield* revert.revert({ sessionID: chat.id, messageID: userMsg.id }).pipe(Effect.exit)
      expect(Exit.isFailure(revertExit)).toBe(true)
      if (Exit.isFailure(revertExit)) {
        expect(Cause.squash(revertExit.cause)).toBeInstanceOf(Session.BusyError)
        expect(Cause.squash(revertExit.cause)).toMatchObject({ _tag: "SessionBusyError", sessionID: chat.id })
      }

      const unrevertExit = yield* revert.unrevert({ sessionID: chat.id }).pipe(Effect.exit)
      expect(Exit.isFailure(unrevertExit)).toBe(true)
      if (Exit.isFailure(unrevertExit)) {
        expect(Cause.squash(unrevertExit.cause)).toBeInstanceOf(Session.BusyError)
      }

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  3_000,
)

it.instance(
  "prompt on an archived session returns the last assistant without starting a run",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.text("final answer")

      const first = yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        model: ref,
        parts: [{ type: "text", text: "hello" }],
      })
      expect(first.info.role).toBe("assistant")
      expect(yield* llm.calls).toBe(1)

      yield* sessions.setArchived({ sessionID: chat.id, time: Date.now() })
      const before = yield* sessions.messages({ sessionID: chat.id })

      const second = yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        model: ref,
        parts: [{ type: "text", text: "are you there?" }],
      })

      // No new run: the previous assistant message is returned unchanged,
      // no additional LLM call happens, and no user message is written.
      expect(second.info.id).toBe(first.info.id)
      expect(yield* llm.calls).toBe(1)
      const after = yield* sessions.messages({ sessionID: chat.id })
      expect(after.length).toBe(before.length)
    }),
  3_000,
)

// Shell semantics

it.instance(
  "shell rejects with BusyError when loop running",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      yield* user(chat.id, "hi")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)

      const exit = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "echo hi" }).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
        expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "SessionBusyError", sessionID: chat.id })
      }

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  3_000,
)

unixNoLLMServer(
  "shell captures stdout and stderr in completed tool output",
  () =>
    Effect.gen(function* () {
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "printf out && printf err >&2",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.output).toContain("out")
      expect(tool.state.output).toContain("err")
      expect(tool.state.metadata.output).toContain("out")
      expect(tool.state.metadata.output).toContain("err")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell completes a fast command on the preferred shell",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "pwd",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.input.command).toBe("pwd")
      expect(tool.state.output).toContain(dir)
      expect(tool.state.metadata.output).toContain(dir)
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell uses configured shell over env shell",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        if (!(yield* hasBash)) return

        const { prompt, chat } = yield* boot()
        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          command: "[[ 1 -eq 1 ]] && printf configured",
        })

        const tool = completedTool(result.parts)
        if (!tool) return
        expect(tool.state.output).toContain("configured")
      }),
    ),
  { config: { ...cfg, shell: "bash" } },
  30_000,
)

unixNoLLMServer(
  "shell commands can change directory after startup",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const { prompt, run, chat } = yield* boot()
      const parent = path.dirname(dir)
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "cd .. && pwd",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.output).toContain(parent)
      expect(tool.state.metadata.output).toContain(parent)
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell lists files from the project directory",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const { prompt, run, chat } = yield* boot()
      yield* writeText(path.join(dir, "README.md"), "# e2e\n")

      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "command ls",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.input.command).toBe("command ls")
      expect(tool.state.output).toContain("README.md")
      expect(tool.state.metadata.output).toContain("README.md")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell captures stderr from a failing command",
  () =>
    Effect.gen(function* () {
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "command -v __nonexistent_cmd_e2e__ || echo 'not found' >&2; exit 1",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.output).toContain("not found")
      expect(tool.state.metadata.output).toContain("not found")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell updates running metadata before process exit",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()

        const fiber = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: "printf first && sleep 0.2 && printf second" })
          .pipe(Effect.forkChild)

        yield* pollWithTimeout(
          Effect.gen(function* () {
            const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
            const taskMsg = msgs.find((item) => item.info.role === "assistant")
            const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
            if (tool?.state.status === "running" && tool.state.metadata?.output.includes("first")) return true
          }),
          "timed out waiting for running shell metadata",
        )

        const exit = yield* Fiber.await(fiber)
        expect(Exit.isSuccess(exit)).toBe(true)
      }),
    ),
  { config: cfg },
  30_000,
)

it.instance(
  "loop waits while shell runs and starts after shell exits",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.text("after-shell")

      const sh = yield* prompt
        .shell({ sessionID: chat.id, agent: "build", command: "sleep 0.2" })
        .pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const loop = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      expect(yield* llm.calls).toBe(0)

      yield* Fiber.await(sh)
      const exit = yield* Fiber.await(loop)

      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        expect(exit.value.info.role).toBe("assistant")
        expect(exit.value.parts.some((part) => part.type === "text" && part.text === "after-shell")).toBe(true)
      }
      expect(yield* llm.calls).toBe(1)
    }),
  { git: true },
  3_000,
)

it.instance(
  "shell completion resumes queued loop callers",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.text("done")

      const sh = yield* prompt
        .shell({ sessionID: chat.id, agent: "build", command: "sleep 0.2" })
        .pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const a = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      const b = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      expect(yield* llm.calls).toBe(0)

      yield* Fiber.await(sh)
      const [ea, eb] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])

      expect(Exit.isSuccess(ea)).toBe(true)
      expect(Exit.isSuccess(eb)).toBe(true)
      if (Exit.isSuccess(ea) && Exit.isSuccess(eb)) {
        expect(ea.value.info.id).toBe(eb.value.info.id)
        expect(ea.value.info.role).toBe("assistant")
      }
      expect(yield* llm.calls).toBe(1)
    }),
  { git: true },
  3_000,
)

unix(
  "command ! expansion uses configured shell over env shell",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        if (!(yield* hasBash)) return
        const { llm } = yield* useServerConfig((url) => ({
          ...providerCfg(url),
          shell: "bash",
          command: {
            probe: {
              template: "Probe: !`[[ 1 -eq 1 ]] && printf configured`",
            },
          },
        }))

        const { prompt, chat } = yield* boot()
        yield* llm.text("done")

        const result = yield* prompt.command({
          sessionID: chat.id,
          command: "probe",
          arguments: "",
        })

        expect(result.info.role).toBe("assistant")
        const inputs = yield* llm.inputs
        expect(JSON.stringify(inputs.at(-1)?.messages)).toContain("configured")
      }),
    ),
  30_000,
)

unix(
  "command executes only original trusted shell blocks and preserves inserted text and output",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const markerName = "must-not-run"
        const { dir, llm } = yield* useServerConfig((url) => {
          return {
            ...providerCfg(url),
            shell: "/bin/sh",
            command: {
              probe: {
                template: [
                  "Argument: $ARGUMENTS",
                  "Trusted: !`printf '%s' 'trusted'`",
                  "Generated: !`printf '%s' '$ARG''UMENTS !'; printf '%s' '$ARGUMENTS_COUNT'; printf '\\140touch " +
                    markerName +
                    "\\140'`",
                  "Project cwd: !`pwd`",
                ].join("\n"),
              },
              append: { template: "Trusted append: !`printf append-trusted`" },
            },
          }
        })
        const marker = path.join(dir, markerName)
        const { prompt, chat } = yield* boot()
        yield* llm.text("done")

        const userText = `literal !\`touch ${marker}\` $ARGUMENTS $&`
        const result = yield* prompt.command({ sessionID: chat.id, command: "probe", arguments: userText })

        expect(result.info.role).toBe("assistant")
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
        const inputs = yield* llm.inputs
        const messages = JSON.stringify(inputs.at(-1)?.messages)
        expect(messages).toContain(userText)
        expect(messages).toContain("trusted")
        expect(messages).toContain(`$ARGUMENTS !$ARGUMENTS_COUNT\`touch ${markerName}\``)
        expect(messages).toContain("$ARGUMENTS_COUNT")
        expect(messages).toContain(dir)

        yield* llm.text("done")
        const appendResult = yield* prompt.command({ sessionID: chat.id, command: "append", arguments: userText })
        expect(appendResult.info.role).toBe("assistant")
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
        const afterAppend = yield* llm.inputs
        expect(JSON.stringify(afterAppend.at(-1)?.messages)).toContain(userText)
        expect(JSON.stringify(afterAppend.at(-1)?.messages)).toContain("append-trusted")
      }),
    ),
  30_000,
)

unix(
  "command arguments containing NUL are rejected before trusted shell execution",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const markerName = "nul-must-not-run"
        const { dir, llm } = yield* useServerConfig((url) => ({
          ...providerCfg(url),
          shell: "/bin/sh",
          command: { probe: { template: `!` + "`touch ${markerName}`" } },
        }))
        const marker = path.join(dir, markerName)
        const { prompt, chat } = yield* boot()
        const result = yield* prompt
          .command({
            sessionID: chat.id,
            command: "probe",
            arguments: "before\0after",
          })
          .pipe(Effect.exit)

        expect(Exit.isFailure(result)).toBe(true)
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
        expect(yield* llm.calls).toBe(0)
      }),
    ),
  30_000,
)

unix(
  "command binds numeric shell arguments as single data values",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useServerConfig((url) => ({
          ...providerCfg(url),
          shell: "/bin/sh",
          command: {
            probe: {
              template: [
                "Question: $1 | $2 | $3",
                "Raw arguments: $ARGUMENTS",
                `Unquoted: !` + "`printf '<%s>|<%s>|<%s>' $1 $2 $3`",
                `Double quoted: !` + "`printf '<%s>' \"$2\"`",
                `Single quoted: !` + "`printf '<%s>' '$3'`",
              ].join("\n"),
            },
          },
        }))
        const marker = path.join(dir, "argument-marker")
        const { prompt, chat } = yield* boot()
        yield* llm.text("done")
        const userArgs = `"hello world" "O'Brien" 'semi;$(touch ${marker});$&\`tick\`\\backslash' "trailing value"`

        const result = yield* prompt.command({ sessionID: chat.id, command: "probe", arguments: userArgs })

        expect(result.info.role).toBe("assistant")
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
        const inputs = yield* llm.inputs
        const messages = JSON.stringify(inputs.at(-1)?.messages)
        expect(messages).toContain("Question: hello world | O'Brien | semi;")
        expect(messages).toContain("trailing value")
        expect(messages).toContain("Unquoted: <hello world>|<O'Brien>|<semi;")
        expect(messages).toContain("Double quoted: <O'Brien>")
        expect(messages).toContain("Single quoted: <semi;")
        expect(messages).toContain(JSON.stringify(userArgs).slice(1, -1))
      }),
    ),
  30_000,
)

unix(
  "skill command appends marker-looking arguments without executing them",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const marker = path.join(dir, "skill-marker")
      yield* writeText(
        path.join(dir, ".opencode", "skills", "probe", "SKILL.md"),
        ["---", "name: probe", "description: test skill command", "---", "", "Trusted: !`printf skill-trusted`"].join(
          "\n",
        ),
      )
      const { prompt, chat } = yield* boot()
      yield* llm.text("done")
      const userText = `append !\`touch ${marker}\` and $ARGUMENTS`

      const result = yield* prompt.command({ sessionID: chat.id, command: "probe", arguments: userText })

      expect(result.info.role).toBe("assistant")
      expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      const inputs = yield* llm.inputs
      const messages = JSON.stringify(inputs.at(-1)?.messages)
      expect(messages).toContain("skill-trusted")
      expect(messages).toContain(userText)
    }),
  30_000,
)

const researchSkillWithLatexExamples = [
  "---",
  "name: research",
  "description: perform academic research",
  "---",
  "",
  "- **行内式子** 使用 $1\\times 1\\times H$",
  "- **数值计算** 使用 $2\\times 10\\times 8 = 160$",
].join("\n")

it.instance(
  "command replaces arguments before resolving markdown references",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      yield* writeText(path.join(dir, ".opencode", "skills", "research", "SKILL.md"), researchSkillWithLatexExamples)
      yield* writeText(
        path.join(dir, ".opencode", "commands", "research.md"),
        [
          "---",
          "description: Test research command",
          "---",
          "",
          "Use @.opencode/skills/research/SKILL.md for instructions.",
          "",
          "Question: $ARGUMENTS",
        ].join("\n"),
      )

      const { prompt, chat } = yield* boot()
      yield* llm.text("done")

      const result = yield* prompt.command({
        sessionID: chat.id,
        command: "research",
        arguments: "帮我查一下什么文献介绍了 Zhu's algebra $A(V)$。",
      })

      expect(result.info.role).toBe("assistant")
      const inputs = yield* llm.inputs
      const messages = JSON.stringify(inputs.at(-1)?.messages)
      expect(messages).toContain("$1\\\\times 1\\\\times H$")
      expect(messages).toContain("$2\\\\times 10\\\\times 8 = 160$")
      expect(messages).toContain("帮我查一下什么文献介绍了 Zhu's algebra $A(V)$。")
      expect(messages).not.toContain("使用 帮我查一下什么文献介绍了 Zhu")
    }),
  { git: true },
)

it.instance("skill-backed slash command appends arguments without replacing LaTeX dollar examples", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig(providerCfg)
    yield* writeText(path.join(dir, ".opencode", "skills", "research", "SKILL.md"), researchSkillWithLatexExamples)

    const { prompt, chat } = yield* boot()
    yield* llm.text("done")

    const result = yield* prompt.command({
      sessionID: chat.id,
      command: "research",
      arguments: "帮我查一下什么文献介绍了 Zhu's algebra $A(V)$。",
    })

    expect(result.info.role).toBe("assistant")
    const inputs = yield* llm.inputs
    const messages = JSON.stringify(inputs.at(-1)?.messages)
    expect(messages).toContain("$1\\\\times 1\\\\times H$")
    expect(messages).toContain("$2\\\\times 10\\\\times 8 = 160$")
    expect(messages).toContain("帮我查一下什么文献介绍了 Zhu's algebra $A(V)$。")
    expect(messages).not.toContain("使用 帮我查一下什么文献介绍了 Zhu")
  }),
)

unixNoLLMServer(
  "cancel interrupts shell and resolves cleanly",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, run, chat } = yield* boot()

        const sh = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: "sleep 30" })
          .pipe(Effect.forkChild)
        yield* waitForBusy(chat.id)

        yield* prompt.cancel(chat.id)

        const status = yield* SessionStatus.Service
        expect((yield* status.get(chat.id)).type).toBe("idle")
        const busy = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
        expect(Exit.isSuccess(busy)).toBe(true)

        const exit = yield* Fiber.await(sh)
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(exit.value.info.role).toBe("assistant")
          const tool = completedTool(exit.value.parts)
          if (tool) {
            expect(tool.state.output).toContain("User aborted the command")
          }
        }
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

unixNoLLMServer(
  "cancel persists aborted shell result when shell ignores TERM",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()
        const { directory: dir } = yield* TestInstance
        const afs = yield* AppFileSystem.Service
        const ready = path.join(dir, ".trap-ready")

        const sh = yield* prompt
          .shell({
            sessionID: chat.id,
            agent: "build",
            // Touch marker AFTER trap installs so the test waits for the actual
            // ignore-TERM state before cancelling; otherwise SIGTERM can arrive
            // before `trap` runs and the escalation path is never exercised.
            command: `trap '' TERM; touch "${ready}"; sleep 30`,
          })
          .pipe(Effect.forkChild)

        yield* Effect.gen(function* () {
          while (!(yield* afs.existsSafe(ready))) {
            yield* Effect.sleep(Duration.millis(10))
          }
        }).pipe(Effect.timeout(Duration.seconds(5)))

        yield* prompt.cancel(chat.id)

        const exit = yield* Fiber.await(sh)
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(exit.value.info.role).toBe("assistant")
          const tool = completedTool(exit.value.parts)
          if (tool) {
            expect(tool.state.output).toContain("User aborted the command")
          }
        }
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

unix(
  "cancel finalizes interrupted bash tool output through normal truncation",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const backgroundShell = yield* BackgroundShell.Service
      const bus = yield* Bus.Service
      const chat = yield* sessions.create({
        title: "Interrupted bash truncation",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "run bash" }],
      })

      yield* llm.tool("bash", {
        command:
          'i=0; while [ "$i" -lt 4000 ]; do printf "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx %05d\\n" "$i"; i=$((i + 1)); done; printf "PROMPT_TRUNCATION_READY\\n"; sleep 30',
        description: "Print many lines",
        timeout: 30_000,
        workdir: path.resolve(dir),
      })

      const created = yield* Deferred.make<BackgroundShell.Info>()
      const shellCreated = yield* bus.subscribe(BackgroundShell.Event.Created)
      yield* Stream.runForEach(shellCreated, (event) => {
        const info = event.properties.info
        if (info.sessionID === chat.id && info.description === "Print many lines") {
          return Deferred.succeed(created, info)
        }
        return Effect.void
      }).pipe(Effect.forkScoped)

      const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      const shell = yield* Deferred.await(created)
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const output = yield* backgroundShell.output(shell.id)
          return output?.includes("PROMPT_TRUNCATION_READY") ? (true as const) : undefined
        }),
        "timed out waiting for shell truncation marker",
      )
      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(run)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isFailure(exit)) return

      const tool = completedTool(exit.value.parts)
      if (!tool) return

      expect(tool.state.metadata.truncated).toBe(true)
      expect(typeof tool.state.metadata.outputPath).toBe("string")
      expect(tool.state.output).toMatch(/\.\.\.output truncated\.\.\./)
      expect(tool.state.output).toMatch(/Full output saved to:\s+\S+/)
      expect(tool.state.output).not.toContain("Tool execution aborted")
    }),
  { git: true },
  30_000,
)

unixNoLLMServer(
  "cancel interrupts loop queued behind shell",
  () =>
    Effect.gen(function* () {
      const { prompt, chat } = yield* boot()

      const sh = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "sleep 30" }).pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const loop = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(loop)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        const tool = completedTool(exit.value.parts)
        expect(tool?.state.output).toContain("User aborted the command")
      }

      yield* Fiber.await(sh)
    }),
  { git: true, config: cfg },
  30_000,
)

unixNoLLMServer(
  "shell rejects when another shell is already running",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()

        const a = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: "sleep 30" })
          .pipe(Effect.forkChild)
        yield* waitForBusy(chat.id)

        const exit = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "echo hi" }).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
        }

        yield* prompt.cancel(chat.id)
        yield* Fiber.await(a)
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

// Abort signal propagation tests for inline tool execution

function hangUntilAborted(tool: { execute: (...args: any[]) => any }) {
  return Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    const aborted = yield* Deferred.make<void>()
    const original = tool.execute
    tool.execute = (_args: any, ctx: any) => {
      ctx.abort.addEventListener("abort", () => succeedVoid(aborted), { once: true })
      if (ctx.abort.aborted) succeedVoid(aborted)
      succeedVoid(ready)
      return Effect.callback<never>(() => Effect.sync(() => succeedVoid(aborted)))
    }
    const restore = Effect.addFinalizer(() => Effect.sync(() => void (tool.execute = original)))
    return { ready, aborted, restore }
  })
}

noLLMServer.instance(
  "interrupt propagates abort signal to read tool via file part (text/plain)",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const registry = yield* ToolRegistry.Service
      const { read } = yield* registry.named()
      const { ready, restore } = yield* hangUntilAborted(read)
      yield* restore

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Abort Test" })

      const testFile = path.join(dir, "test.txt")
      yield* writeText(testFile, "hello world")

      const fiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          parts: [
            { type: "text", text: "read this" },
            { type: "file", url: `file://${testFile}`, filename: "test.txt", mime: "text/plain" },
          ],
        })
        .pipe(Effect.forkChild)

      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for read tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  { config: cfg },
  30_000,
)

noLLMServer.instance(
  "interrupt propagates abort signal to read tool via file part (directory)",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const registry = yield* ToolRegistry.Service
      const { read } = yield* registry.named()
      const { ready, restore } = yield* hangUntilAborted(read)
      yield* restore

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Abort Test" })

      const fiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          parts: [
            { type: "text", text: "read this" },
            { type: "file", url: `file://${dir}`, filename: "dir", mime: "application/x-directory" },
          ],
        })
        .pipe(Effect.forkChild)

      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for read tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  { config: cfg },
  30_000,
)

// Missing file handling

for (const kind of ["binary", "missing", "directory"] as const) {
  it.instance(
    `keeps recoverable ${kind} attachment failures in context without a session error`,
    () =>
      Effect.gen(function* () {
        const { dir, llm } = yield* useServerConfig(providerCfg)
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({})
        const filepath = path.join(dir, kind === "binary" ? "video.mp4" : kind)
        if (kind === "binary") yield* writeText(filepath, "\u0000\u0000\u0000\u0018ftypmp42\u0000\u0000\u0000\u0000")
        if (kind === "directory") {
          yield* ensureDir(filepath)
          const { read } = yield* (yield* ToolRegistry.Service).named()
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const original = read.execute
              read.execute = () => Effect.fail(new Error("Directory read failed"))
              return original
            }),
            (original) =>
              Effect.sync(() => {
                read.execute = original
              }),
          )
        }

        const errors: unknown[] = []
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const listener = (event: Parameters<typeof GlobalBus.emit>[1]) => {
              if (event.payload.type === "session.error" && event.payload.properties.sessionID === session.id)
                errors.push(event.payload.properties.error)
            }
            GlobalBus.on("event", listener)
            return listener
          }),
          (listener) =>
            Effect.sync(() => {
              GlobalBus.off("event", listener)
            }),
        )

        yield* llm.push(reply().text("I can continue using another tool.").stop())
        const result = yield* prompt.prompt({
          sessionID: session.id,
          agent: "build",
          parts: [
            { type: "text", text: "Inspect this attachment" },
            {
              type: "file",
              mime: kind === "directory" ? "application/x-directory" : "text/plain",
              filename: path.basename(filepath),
              url: pathToFileURL(filepath).href,
            },
          ],
        })

        expect(errors).toEqual([])
        expect(JSON.stringify((yield* llm.inputs)[0]?.messages)).toContain(`Read tool failed to read ${filepath}`)
        expect(result.info.role).toBe("assistant")
        if (result.info.role === "assistant") {
          expect(result.info.error).toBeUndefined()
          expect(result.info.finish).toBe("stop")
        }
        const stored = (yield* sessions.messages({ sessionID: session.id })).flatMap((message) => message.parts)
        expect(
          stored.some(
            (part) => part.type === "text" && part.synthetic && part.text.includes("Read tool failed to read"),
          ),
        ).toBe(true)
      }),
    { config: cfg },
  )
}

noLLMServer.instance(
  "does not fail the prompt when a file part is missing",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const missing = path.join(dir, "does-not-exist.ts")
      const msg = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [
          { type: "text", text: "please review @does-not-exist.ts" },
          {
            type: "file",
            mime: "text/plain",
            url: `file://${missing}`,
            filename: "does-not-exist.ts",
          },
        ],
      })

      if (msg.info.role !== "user") throw new Error("expected user message")
      const hasFailure = msg.parts.some(
        (part) => part.type === "text" && part.synthetic && part.text.includes("Read tool failed to read"),
      )
      expect(hasFailure).toBe(true)

      yield* sessions.remove(session.id)
    }),
  { config: cfg },
)

noLLMServer.instance(
  "keeps stored part order stable when file resolution is async",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const missing = path.join(dir, "still-missing.ts")
      const msg = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [
          {
            type: "file",
            mime: "text/plain",
            url: `file://${missing}`,
            filename: "still-missing.ts",
          },
          { type: "text", text: "after-file" },
        ],
      })

      if (msg.info.role !== "user") throw new Error("expected user message")

      const stored = yield* MessageV2.get({
        sessionID: session.id,
        messageID: msg.info.id,
      })
      const text = stored.parts.filter((part) => part.type === "text").map((part) => part.text)

      expect(text[0]?.startsWith("Called the Read tool with the following input:")).toBe(true)
      expect(text[1]?.includes("Read tool failed to read")).toBe(true)
      expect(text[2]).toBe("after-file")

      yield* sessions.remove(session.id)
    }),
  { config: cfg },
)

noLLMServer.instance(
  "resolves configured reference mentions before workspace paths and agents",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const docs = path.join(dir, "external-docs")
      yield* ensureDir(path.join(docs, "guide"))
      yield* ensureDir(path.join(dir, "docs"))
      yield* writeText(path.join(docs, "README.md"), "reference readme")
      yield* writeText(path.join(docs, "guide", "intro.md"), "reference intro")
      yield* writeText(path.join(dir, "docs", "README.md"), "workspace readme")

      const prompt = yield* SessionPrompt.Service
      const parts = yield* prompt.resolvePromptParts(
        "Use @docs and @docs/README.md and @docs/guide and @docs/missing.md and @docs/README.md and @build",
      )
      const references = parts.filter(
        (part): part is MessageV2.TextPartInput =>
          part.type === "text" && part.synthetic === true && part.text.startsWith("Referenced configured reference "),
      )
      const files = parts.filter((part): part is MessageV2.FilePartInput => part.type === "file")
      const agents = parts.filter((part): part is MessageV2.AgentPartInput => part.type === "agent")
      const bare = references.find((part) => part.text.includes("@docs."))
      const missing = references.find((part) => part.text.includes("@docs/missing.md"))
      const guide = files.find((part) => part.filename === "docs/guide")

      expect(references.length).toBe(2)
      expect(bare?.metadata?.reference).toMatchObject({
        name: "docs",
        kind: "local",
        path: docs,
      })
      expect(missing?.text).toContain("Path does not exist inside configured reference @docs")
      expect(missing?.metadata?.reference).toMatchObject({
        target: "missing.md",
        targetPath: path.join(docs, "missing.md"),
      })

      expect(files.length).toBe(2)
      expect(files.map((file) => fileURLToPath(file.url)).sort()).toEqual(
        [path.join(docs, "README.md"), path.join(docs, "guide")].sort(),
      )
      expect(guide?.mime).toBe("application/x-directory")
      expect(agents.map((agent) => agent.name)).toEqual(["build"])
    }),
  {
    config: {
      ...cfg,
      reference: {
        docs: "./external-docs",
      },
    },
  },
)

noLLMServer.instance(
  "injects metadata for bare configured reference mentions",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const docs = path.join(dir, "external-docs")
      yield* ensureDir(docs)

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const message = yield* prompt.prompt({
        sessionID: session.id,
        noReply: true,
        parts: yield* prompt.resolvePromptParts("Use @docs for context"),
      })

      const stored = yield* MessageV2.get({ sessionID: session.id, messageID: message.info.id })
      const synthetic = stored.parts.filter(
        (part): part is MessageV2.TextPart => part.type === "text" && part.synthetic === true,
      )
      const reference = synthetic.find((part) => part.text.startsWith("Referenced configured reference @docs."))

      expect(reference?.metadata?.reference).toMatchObject({ name: "docs", kind: "local", path: docs })
      expect(synthetic.some((part) => part.text.includes(`Reference root: ${docs}`))).toBe(true)
      expect(synthetic.some((part) => part.text.includes("subagent scout"))).toBe(true)

      yield* sessions.remove(session.id)
    }),
  {
    config: {
      ...cfg,
      reference: {
        docs: "./external-docs",
      },
    },
  },
)

noLLMServer.instance(
  "injects metadata for configured reference file attachments",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const docs = path.join(dir, "external-docs")
      const readme = path.join(docs, "README.md")
      yield* ensureDir(docs)
      yield* writeText(readme, "reference readme")

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const message = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [
          { type: "text", text: "Read @docs/README.md" },
          {
            type: "file",
            mime: "text/plain",
            filename: "docs/README.md",
            url: pathToFileURL(readme).href,
            source: {
              type: "file",
              path: "docs/README.md",
              text: { value: "@docs/README.md", start: 5, end: 20 },
            },
          },
        ],
      })

      const stored = yield* MessageV2.get({ sessionID: session.id, messageID: message.info.id })
      const synthetic = stored.parts.filter(
        (part): part is MessageV2.TextPart => part.type === "text" && part.synthetic === true,
      )
      const reference = synthetic.find((part) =>
        part.text.startsWith("Referenced configured reference @docs/README.md."),
      )

      expect(reference?.metadata?.reference).toMatchObject({
        name: "docs",
        kind: "local",
        path: docs,
        target: "README.md",
        targetPath: readme,
        source: { value: "@docs/README.md", start: 5, end: 20 },
      })
      expect(synthetic.findIndex((part) => part === reference)).toBeLessThan(
        synthetic.findIndex((part) => part.text.startsWith("Called the Read tool with the following input:")),
      )

      yield* sessions.remove(session.id)
    }),
  {
    config: {
      ...cfg,
      reference: {
        docs: "./external-docs",
      },
    },
  },
)

// Special characters in filenames

noLLMServer.instance(
  "handles filenames with # character",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      yield* writeText(path.join(dir, "file#name.txt"), "special content\n")

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const parts = yield* prompt.resolvePromptParts("Read @file#name.txt")
      const fileParts = parts.filter((part) => part.type === "file")

      expect(fileParts.length).toBe(1)
      expect(fileParts[0].filename).toBe("file#name.txt")
      expect(fileParts[0].url).toContain("%23")

      const decodedPath = fileURLToPath(fileParts[0].url)
      expect(decodedPath).toBe(path.join(dir, "file#name.txt"))

      const message = yield* prompt.prompt({
        sessionID: session.id,
        parts,
        noReply: true,
      })
      const stored = yield* MessageV2.get({ sessionID: session.id, messageID: message.info.id })
      const textParts = stored.parts.filter((part) => part.type === "text")
      const hasContent = textParts.some((part) => part.text.includes("special content"))
      expect(hasContent).toBe(true)

      yield* sessions.remove(session.id)
    }),
  { git: true, config: cfg },
)

// Regression: empty assistant turn loop

it.instance("continues output-limited replies without repeating or persisting a user prompt", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Output limit recovery" })
    yield* llm.push(
      reply().text("first part").length(),
      reply().text("second part").length(),
      reply().text("done").stop(),
    )
    const result = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      parts: [{ type: "text", text: "continue safely" }],
    })
    expect(result.info.error).toBeUndefined()
    expect(result.parts.some((part) => part.type === "text" && part.text === "done")).toBe(true)
    expect(yield* llm.calls).toBe(3)
    const history = yield* sessions.messages({ sessionID: chat.id })
    expect(history.filter((message) => message.info.role === "user")).toHaveLength(1)
    expect(history.filter((message) => message.info.role === "assistant")).toHaveLength(3)
    const inputs = yield* llm.inputs
    expect(JSON.stringify(inputs[1])).toContain("Break the remaining work into smaller pieces")
    expect(JSON.stringify(inputs[1])).toContain("first part")
  }),
)

it.instance("bounds output limit continuations and resets the budget on new user input", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Bounded output limit" })
    yield* llm.push(...Array.from({ length: 3 }, () => reply().text("partial").length()))
    const result = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      parts: [{ type: "text", text: "large answer" }],
    })
    expect(result.info.error).toMatchObject({
      data: { message: "Response still truncated after two output token limit continuations" },
    })
    expect(yield* llm.calls).toBe(3)
    yield* llm.push(reply().text("new partial").length(), reply().text("new answer").stop())
    const next = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      parts: [{ type: "text", text: "try a smaller answer" }],
    })
    expect(next.info.error).toBeUndefined()
    expect(yield* llm.calls).toBe(5)
  }),
)

it.instance("recovers truncated tool input without executing the partial call", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { directory } = yield* TestInstance
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const fs = yield* AppFileSystem.Service
    const chat = yield* sessions.create({ title: "Truncated tool input" })
    const file = path.join(directory, "must-not-exist.txt")
    yield* llm.push(
      reply().pendingTool("write", { filePath: file, content: "not complete" }).length(),
      reply().text("recovered").stop(),
    )
    const result = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      parts: [{ type: "text", text: "test truncated arguments" }],
    })
    expect(result.info.error).toBeUndefined()
    expect(yield* llm.calls).toBe(2)
    expect(yield* fs.exists(file)).toBe(false)
    const history = yield* sessions.messages({ sessionID: chat.id })
    const part = history.flatMap((message) => message.parts).find((part) => part.type === "tool")
    expect(part?.type === "tool" && part.state.status === "error" && part.state.error).toContain("output token limit")
    expect(JSON.stringify((yield* llm.inputs)[1])).toContain("was not executed")
  }),
)

it.instance("does not loop empty assistant turns for a simple reply", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt regression" })

    yield* llm.text("packages/opencode/src/session/processor.ts")

    const result = yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      parts: [{ type: "text", text: "Where is SessionProcessor?" }],
    })

    expect(result.info.role).toBe("assistant")
    expect(result.parts.some((part) => part.type === "text" && part.text.includes("processor.ts"))).toBe(true)

    const msgs = yield* sessions.messages({ sessionID: session.id })
    expect(msgs.filter((msg) => msg.info.role === "assistant")).toHaveLength(1)
    expect(yield* llm.calls).toBe(1)
  }),
)

it.instance(
  "records aborted errors when prompt is cancelled mid-stream",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({ title: "Prompt cancel regression" })

      yield* llm.hang

      const fiber = yield* prompt
        .prompt({
          sessionID: session.id,
          agent: "build",
          parts: [{ type: "text", text: "Cancel me" }],
        })
        .pipe(Effect.forkChild)

      yield* llm.wait(1)
      yield* prompt.cancel(session.id)

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        expect(exit.value.info.role).toBe("assistant")
        if (exit.value.info.role === "assistant") {
          expect(exit.value.info.error?.name).toBe("MessageAbortedError")
        }
      }

      const msgs = yield* sessions.messages({ sessionID: session.id })
      const last = msgs.findLast((msg) => msg.info.role === "assistant")
      expect(last?.info.role).toBe("assistant")
      if (last?.info.role === "assistant") {
        expect(last.info.error?.name).toBe("MessageAbortedError")
      }
    }),
  3_000,
)

noLLMServer.instance(
  "cancel finalizes orphaned incomplete assistant messages",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({ title: "Orphaned cancel regression" })

      const userMsg = yield* user(session.id, "hello")
      const assistant: MessageV2.Assistant = {
        id: MessageID.ascending(),
        role: "assistant",
        parentID: userMsg.id,
        sessionID: session.id,
        mode: "build",
        agent: "build",
        cost: 0,
        path: { cwd: "/tmp", root: "/tmp" },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ref.modelID,
        providerID: ref.providerID,
        time: { created: Date.now() },
      }
      yield* sessions.updateMessage(assistant)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistant.id,
        sessionID: session.id,
        type: "tool",
        callID: "call_orphaned_question",
        tool: "question",
        state: {
          status: "running",
          input: { questions: [] },
          time: { start: Date.now() },
        },
      })

      yield* prompt.cancel(session.id)

      const messages = yield* sessions.messages({ sessionID: session.id })
      const last = messages.at(-1)
      expect(last?.info.role).toBe("assistant")
      if (last?.info.role === "assistant") {
        expect(typeof last.info.time.completed).toBe("number")
        expect(last.info.error?.name).toBe("MessageAbortedError")
      }
      const tool = last?.parts.find((part): part is MessageV2.ToolPart => part.type === "tool")
      expect(tool?.state.status).toBe("error")
      if (tool?.state.status === "error") {
        expect(tool.state.error).toBe("Tool execution aborted")
        expect(tool.state.metadata?.interrupted).toBe(true)
        expect(tool.state.metadata?.abortSource).toBe("user-cancel")
        expect(typeof tool.state.time.end).toBe("number")
      }
    }),
  3_000,
)

// Agent variant

noLLMServer.instance(
  "applies agent variant only when using agent model",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const other = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        model: { providerID: ProviderID.make("opencode"), modelID: ModelID.make("kimi-k2.5-free") },
        noReply: true,
        parts: [{ type: "text", text: "hello" }],
      })
      if (other.info.role !== "user") throw new Error("expected user message")
      expect(other.info.model.variant).toBeUndefined()

      const match = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "hello again" }],
      })
      if (match.info.role !== "user") throw new Error("expected user message")
      expect(match.info.model).toEqual({
        providerID: ProviderID.make("test"),
        modelID: ModelID.make("test-model"),
        variant: "xhigh",
      })
      expect(match.info.model.variant).toBe("xhigh")

      const override = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        variant: "high",
        parts: [{ type: "text", text: "hello third" }],
      })
      if (override.info.role !== "user") throw new Error("expected user message")
      expect(override.info.model.variant).toBe("high")

      yield* sessions.remove(session.id)
    }),
  {
    config: {
      ...cfg,
      provider: {
        ...cfg.provider,
        test: {
          ...cfg.provider.test,
          models: {
            "test-model": {
              ...cfg.provider.test.models["test-model"],
              variants: { xhigh: {}, high: {} },
            },
          },
        },
      },
      agent: {
        build: {
          model: "test/test-model",
          variant: "xhigh",
        },
      },
    },
  },
)

// Agent / command resolution errors

noLLMServer.instance(
  "unknown agent throws typed error",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .prompt({
          sessionID: session.id,
          agent: "nonexistent-agent-xyz",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(err).not.toBeInstanceOf(TypeError)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain('Agent not found: "nonexistent-agent-xyz"')
        }
      }
    }),
  30_000,
)

noLLMServer.instance(
  "unknown agent error includes available agent names",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .prompt({
          sessionID: session.id,
          agent: "nonexistent-agent-xyz",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain("build")
        }
      }
    }),
  30_000,
)

noLLMServer.instance(
  "unknown command throws typed error with available names",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .command({
          sessionID: session.id,
          command: "nonexistent-command-xyz",
          arguments: "",
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(err).not.toBeInstanceOf(TypeError)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain('Command not found: "nonexistent-command-xyz"')
          expect(err.data.message).toContain("init")
        }
      }
    }),
  30_000,
)

it.instance(
  "prompt submitted before question registration skips the stale question and processes the prompt",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const question = yield* Question.Service

      const session = yield* sessions.create({
        title: "Late question registration",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "finish the task, then ask a question" }],
      })

      const gate = Promise.withResolvers<void>()
      yield* llm.push(
        reply()
          .text("task finished")
          .tool("question", {
            questions: [
              {
                question: "What next?",
                header: "Next",
                options: [{ label: "Done", description: "finish" }],
              },
            ],
          })
          .wait(gate.promise),
      )
      yield* llm.text("processed queued prompt")

      const firstRun = yield* prompt.loop({ sessionID: session.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)

      const queuedRun = yield* prompt
        .prompt({
          sessionID: session.id,
          agent: "build",
          parts: [{ type: "text", text: "submit" }],
        })
        .pipe(Effect.forkChild)

      const queuedMessageID = yield* pollWithTimeout(
        Effect.gen(function* () {
          const messages = yield* sessions.messages({ sessionID: session.id })
          const found = messages.find(
            (message) =>
              message.info.role === "user" &&
              message.parts.some((part) => part.type === "text" && part.text === "submit"),
          )
          return found?.info.id
        }),
        "queued prompt was not persisted before the question arrived",
      )

      gate.resolve()

      const result = yield* awaitWithTimeout(
        Fiber.join(queuedRun),
        "queued prompt stayed blocked after its superseded question arrived",
        "3 seconds",
      )
      yield* awaitWithTimeout(Fiber.join(firstRun), "original run did not unwind", "3 seconds")

      expect(yield* llm.calls).toBe(2)
      expect(result.info.role).toBe("assistant")
      expect(result.info.role === "assistant" ? result.info.parentID : undefined).toBe(queuedMessageID)
      expect(result.parts.some((part) => part.type === "text" && part.text === "processed queued prompt")).toBe(true)
      expect((yield* question.list()).filter((item) => item.sessionID === session.id)).toHaveLength(0)

      const messages = yield* sessions.messages({ sessionID: session.id })
      const questionPart = messages
        .flatMap((item) => item.parts)
        .find((part): part is MessageV2.ToolPart => part.type === "tool" && part.tool === "question")
      expect(questionPart?.state.status).toBe("error")
      expect(
        questionPart?.state.status === "error" ? questionPart.state.metadata?.questionRequest : undefined,
      ).toBeUndefined()
    }),
  30_000,
)

it.instance(
  "background inject expires superseded pending question and continues the session",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const question = yield* Question.Service
      const status = yield* SessionStatus.Service

      const session = yield* sessions.create({
        title: "Background inject unblocks question",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "kick off a background task, then ask me something" }],
      })

      // Reply 1: the model asks a question, blocking the run on the tool.
      yield* llm.tool("question", {
        questions: [
          {
            question: "Keep going?",
            header: "Next",
            options: [
              { label: "Yes", description: "continue" },
              { label: "No", description: "stop" },
            ],
          },
        ],
      })
      // Reply 2: consumed by the run resumed after the background inject.
      yield* llm.text("resumed after background task result")

      const runFiber = yield* prompt.loop({ sessionID: session.id }).pipe(Effect.forkChild)
      yield* waitForBusy(session.id)
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const list = yield* question.list()
          return list.some((q) => q.sessionID === session.id) ? (true as const) : undefined
        }),
        "question never became pending",
      )

      // Background task completion injects a synthetic prompt while the
      // question tool blocks the run (noReply mirrors TaskTool inject).
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [
          {
            type: "text",
            synthetic: true,
            text: "Background task completed: <task_result>done</task_result>",
            metadata: { kind: "background-task-injection", description: "side quest", state: "completed" },
          },
        ],
      })

      // The pending question is expired without any user interaction...
      const list = yield* question.list()
      expect(list.filter((q) => q.sessionID === session.id)).toHaveLength(0)

      // ...and the previously blocked run unwinds on its own to idle.
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const s = yield* status.get(session.id)
          return s.type === "idle" ? (true as const) : undefined
        }),
        "session never returned to idle after question expiry",
      )

      // The blocked loop fiber finishes; its question tool part errored.
      const first = yield* Fiber.await(runFiber)
      expect(Exit.isSuccess(first)).toBe(true)

      // resumeWhenIdle equivalent: a fresh loop delivers the injected message
      // to the model without waiting for a manual skip.
      const result = yield* prompt.loop({ sessionID: session.id })
      expect(yield* llm.calls).toBe(2)
      expect(result.info.role).toBe("assistant")
      expect(
        result.parts.some((part) => part.type === "text" && part.text === "resumed after background task result"),
      ).toBe(true)

      const inputs = yield* llm.inputs
      expect(inputs).toHaveLength(2)
      expect(JSON.stringify(inputs[1])).toContain("Background task completed")

      const messages = yield* sessions.messages({ sessionID: session.id })
      const questionPart = messages
        .flatMap((message) => message.parts)
        .find((part): part is MessageV2.ToolPart => part.type === "tool" && part.tool === "question")
      expect(questionPart?.state.status).toBe("error")
    }),
  30_000,
)

it.instance(
  "durable inbox completion unblocks a pending question and advances automatically",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { llm } = yield* useServerConfig(providerCfg)
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const question = yield* Question.Service
        const backgroundShell = yield* BackgroundShell.Service
        const inbox = yield* SessionInput.Service
        const session = yield* sessions.create({
          title: "Durable inbox unblocks question",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })
        yield* user(session.id, "ask a question while background work finishes")
        yield* llm.push(
          reply().tool("question", {
            questions: [
              {
                question: "Keep waiting?",
                header: "Next",
                options: [{ label: "Yes", description: "continue" }],
              },
            ],
          }),
          reply().text("automatically resumed from durable inbox").stop(),
        )

        const runFiber = yield* prompt.loop({ sessionID: session.id }).pipe(Effect.forkChild)
        yield* pollWithTimeout(
          question
            .list()
            .pipe(
              Effect.map((items) =>
                items.some((item) => item.sessionID === session.id) ? (true as const) : undefined,
              ),
            ),
          "question never became pending",
        )
        yield* backgroundShell.create({
          sessionID: session.id,
          command: "sleep 0.2; printf durable-question-result",
          description: "durable question result",
          background: true,
        })

        yield* awaitWithTimeout(llm.wait(2), "durable inbox did not start the automatic follow-up", "5 seconds")
        yield* awaitWithTimeout(
          Fiber.await(runFiber),
          "question run did not settle after inbox completion",
          "5 seconds",
        )
        expect(yield* llm.calls).toBe(2)
        expect((yield* question.list()).filter((item) => item.sessionID === session.id)).toEqual([])
        expect((yield* inbox.cursor(session.id)).consumedSeq).toBe(0)
        expect(yield* inbox.promotedUnacked(session.id)).toEqual([])
        const inputs = yield* llm.inputs
        expect(JSON.stringify(inputs[1]?.messages)).toContain("durable-question-result")
      }),
    ),
  30_000,
)

it.instance(
  "Pro completion unblocks a pending waiting question while partial progress remains deferred",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const question = yield* Question.Service
      const inbox = yield* SessionInput.Service
      const session = yield* sessions.create({
        title: "Pro completion while waiting",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* user(session.id, "consult the adviser and wait for its answer")
      yield* llm.push(
        reply().tool("question", {
          questions: [
            {
              question: "Keep waiting for Pro?",
              header: "Wait",
              options: [{ label: "Wait", description: "continue waiting" }],
            },
          ],
        }),
        reply().text("Full Pro answer delivered automatically").stop(),
      )
      const run = yield* prompt.loop({ sessionID: session.id }).pipe(Effect.forkChild)
      yield* pollWithTimeout(
        question.list().pipe(Effect.map((items) => (items.some((i) => i.sessionID === session.id) ? true : undefined))),
        "waiting question was not registered",
      )
      yield* inbox.admit({
        id: "gpt_wait:notification:1",
        sessionID: session.id,
        source: "background-gpt-pro",
        prompt: {
          text: "Partial Pro answer",
          agent: "build",
          model: ref,
          metadata: {
            kind: "background-gpt-pro-injection",
            phase: "generating",
            notificationType: "progress",
            consultationID: "gpt_wait",
          },
        },
      })
      yield* prompt.drain(session.id)
      expect((yield* question.list()).filter((i) => i.sessionID === session.id)).toHaveLength(1)
      expect(yield* llm.calls).toBe(1)
      expect(yield* inbox.pending(session.id)).toHaveLength(1)
      yield* inbox.admit({
        id: "gpt_wait:notification:2",
        sessionID: session.id,
        source: "background-gpt-pro",
        prompt: {
          text: "Complete Pro answer, not a partial result",
          agent: "build",
          model: ref,
          metadata: {
            kind: "background-gpt-pro-injection",
            phase: "completed",
            notificationType: "completed",
            consultationID: "gpt_wait",
          },
        },
      })
      yield* prompt.drain(session.id)
      yield* awaitWithTimeout(llm.wait(2), "Pro completion did not unblock the waiting question", "5 seconds")
      yield* awaitWithTimeout(Fiber.await(run), "question run did not settle", "5 seconds")
      expect((yield* question.list()).filter((i) => i.sessionID === session.id)).toEqual([])
      expect(JSON.stringify((yield* llm.inputs)[1]?.messages)).toContain("Complete Pro answer, not a partial result")
      expect(yield* inbox.promotedUnacked(session.id)).toEqual([])
    }),
  30000,
)

it.instance(
  "stop-after-step latch blocks tool calls the model emits after arming",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const gate = yield* Deferred.make<void>()
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service
      const chat = yield* sessions.create({
        title: "Stop after step",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })

      yield* llm.push(
        reply().wait(deferredAsPromise(gate)).text("Let me look for the files.").tool("glob", { pattern: "**/*.txt" }),
      )

      const runFiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          model: ref,
          parts: [{ type: "text", text: "find text files" }],
        })
        .pipe(Effect.forkChild)

      yield* llm.wait(1)

      const msgID = yield* pollWithTimeout(
        sessions.messages({ sessionID: chat.id }).pipe(
          Effect.map((msgs) => {
            const active = msgs.find(
              (msg) => msg.info.role === "assistant" && typeof msg.info.time.completed !== "number",
            )
            return active?.info.id
          }),
        ),
        "timed out waiting for the active assistant message",
      )

      yield* prompt.prepareStopAfterStep(chat.id, msgID)
      yield* Deferred.succeed(gate, void 0)

      const exit = yield* Fiber.await(runFiber)
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(yield* llm.calls).toBe(1)

      const msgs = yield* sessions.messages({ sessionID: chat.id })
      const assistants = msgs.filter((msg) => msg.info.role === "assistant")
      expect(assistants).toHaveLength(1)
      expect(assistants[0]?.info.error).toBeUndefined()
      expect(typeof assistants[0]?.info.time.completed).toBe("number")

      const tool = msgs
        .flatMap((msg) => msg.parts)
        .find((part): part is MessageV2.ToolPart => part.type === "tool" && part.tool === "glob")
      expect(tool?.state.status).toBe("error")
      if (tool?.state.status !== "error") return
      expect(tool.state.error).toBe("Stopped before execution")
      expect(tool.state.metadata?.interrupted).toBe(true)
      expect(tool.state.metadata?.abortSource).toBe("stop-after-step")

      const state = yield* status.get(chat.id)
      expect(state.type).toBe("idle")
    }),
  5_000,
)

it.instance(
  "stop-after-step stops cleanly after an in-flight tool finishes and allows pending background notifications to wake the session",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const gate = yield* Deferred.make<void>()
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const inbox = yield* SessionInput.Service
      const status = yield* SessionStatus.Service
      const chat = yield* sessions.create({
        title: "Stop after step allows background wake",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })

      yield* llm.push(
        reply().wait(deferredAsPromise(gate)).text("Let me look for the files.").tool("glob", { pattern: "**/*.txt" }),
        reply().text("woken by background notification").stop(),
      )

      const runFiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          model: ref,
          parts: [{ type: "text", text: "find text files" }],
        })
        .pipe(Effect.forkChild)

      yield* llm.wait(1)

      const msgID = yield* pollWithTimeout(
        sessions.messages({ sessionID: chat.id }).pipe(
          Effect.map((msgs) => {
            const active = msgs.find(
              (msg) => msg.info.role === "assistant" && typeof msg.info.time.completed !== "number",
            )
            return active?.info.id
          }),
        ),
        "timed out waiting for the active assistant message",
      )

      yield* inbox.admit({
        id: "evt_bg_wakes_after_stop_after_step",
        sessionID: chat.id,
        source: "background-task",
        prompt: {
          text: "background task finished before stop-after-step",
          agent: "build",
          model: { providerID: ref.providerID, modelID: ref.modelID },
          metadata: { kind: "background-task-injection", state: "completed" },
        },
      })

      yield* prompt.prepareStopAfterStep(chat.id, msgID)
      expect(yield* status.get(chat.id)).toEqual({ type: "busy", stopAfterStep: true })
      yield* Deferred.succeed(gate, void 0)

      const exit = yield* Fiber.await(runFiber)
      expect(Exit.isSuccess(exit)).toBe(true)

      // Background notification wakes the session asynchronously once the stopped step reaches idle.
      yield* awaitWithTimeout(llm.wait(2), "background notification did not wake after stop-after-step", "3 seconds")
      yield* pollWithTimeout(
        status.get(chat.id).pipe(Effect.map((item) => (item.type === "idle" ? item : undefined))),
        "woken background turn did not settle to idle",
      )

      expect(yield* llm.calls).toBe(2)
      expect(yield* inbox.pending(chat.id)).toEqual([])
      const inputs = yield* llm.inputs
      expect(JSON.stringify(inputs[1]?.messages)).toContain("background task finished before stop-after-step")
    }),
  5_000,
)

it.instance(
  "without the stop-after-step latch the tool runs and the loop continues",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const gate = yield* Deferred.make<void>()
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "No latch control",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })

      yield* llm.push(
        reply().wait(deferredAsPromise(gate)).text("Let me look for the files.").tool("glob", { pattern: "**/*.txt" }),
      )
      yield* llm.text("done")

      const runFiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          model: ref,
          parts: [{ type: "text", text: "find text files" }],
        })
        .pipe(Effect.forkChild)

      yield* llm.wait(1)
      yield* Deferred.succeed(gate, void 0)

      const exit = yield* Fiber.await(runFiber)
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(yield* llm.calls).toBe(2)

      const msgs = yield* sessions.messages({ sessionID: chat.id })
      const tool = msgs
        .flatMap((msg) => msg.parts)
        .find((part): part is CompletedToolPart => part.type === "tool" && part.tool === "glob")
      expect(tool?.state.status).toBe("completed")
      expect(tool?.state.output).toBeDefined()
    }),
  5_000,
)

it.instance(
  "clearing the stop-after-step latch lets later tool calls run",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const gate = yield* Deferred.make<void>()
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Stop after step cleared",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })

      yield* llm.push(
        reply().wait(deferredAsPromise(gate)).text("Let me look for the files.").tool("glob", { pattern: "**/*.txt" }),
      )
      yield* llm.text("done")

      const runFiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          model: ref,
          parts: [{ type: "text", text: "find text files" }],
        })
        .pipe(Effect.forkChild)

      yield* llm.wait(1)

      const msgID = yield* pollWithTimeout(
        sessions.messages({ sessionID: chat.id }).pipe(
          Effect.map((msgs) => {
            const active = msgs.find(
              (msg) => msg.info.role === "assistant" && typeof msg.info.time.completed !== "number",
            )
            return active?.info.id
          }),
        ),
        "timed out waiting for the active assistant message",
      )

      yield* prompt.prepareStopAfterStep(chat.id, msgID)
      yield* prompt.clearStopAfterStep(chat.id)
      yield* Deferred.succeed(gate, void 0)

      const exit = yield* Fiber.await(runFiber)
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(yield* llm.calls).toBe(2)

      const msgs = yield* sessions.messages({ sessionID: chat.id })
      const tool = msgs
        .flatMap((msg) => msg.parts)
        .find((part): part is CompletedToolPart => part.type === "tool" && part.tool === "glob")
      expect(tool?.state.status).toBe("completed")
    }),
  5_000,
)
