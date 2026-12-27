import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test"
import { Worktree } from "@/utils/worktree"
import { pendingProjectTaskMount, setPendingProjectTaskMount } from "@/components/session/pending-project-task-mount"
import type { ContextItem, Prompt } from "@/context/prompt"
import { pendingSessionKey, pendingSessionSubmissions } from "./pending-session"
import { working } from "@opencode-ai/ui/session-activity"
import { createSessionTransport } from "@/context/session-transport"
import { LocalBackendUnavailableError } from "@/services/transport"

let createPromptSubmit: typeof import("./submit").createPromptSubmit
let sendFollowupDraft: typeof import("./submit").sendFollowupDraft
const toasts: Array<{ title?: string; description?: string }> = []
const history = {
  pending: () => false,
  send: <T>(_directory: string, _sessionID: string, request: () => Promise<T>) => request(),
}

const createdClients: string[] = []
const createdSessions: string[] = []
type SessionCreateBody = {
  id?: string
  cwd?: string
  channel?: { kind: "acp" | "cli"; advisor: string; model?: string; mode?: string }
}
const sessionCreateOptions: Array<{ directory: string; body?: SessionCreateBody }> = []
const enabledAutoAccept: Array<{ sessionID: string; directory: string }> = []
const optimistic: Array<{
  directory?: string
  sessionID?: string
  message: {
    id?: string
    agent: string
    model: { providerID: string; modelID: string; variant?: string }
  }
}> = []
const optimisticSeeded: boolean[] = []
const storedSessions: Record<string, Array<{ id: string; title?: string }>> = {}
const promoted: Array<{ directory: string; sessionID: string }> = []
const sentShell: string[] = []
const sentCommands: Array<{ directory: string; messageID?: string }> = []
const availableCommands: Array<{ name: string }> = []
const sentPrompts: Array<{ directory: string; sessionID: string }> = []
const flushedSessions: Array<{ directory: string; sessionID: string }> = []
const abortedSessions: Array<{ directory: string; sessionID: string; mode?: "full" | "pause" }> = []
const syncedDirectories: string[] = []
const messagePages: Record<string, Array<{ info: { id: string } }>> = {}
const syncEvents: string[] = []
const sessionTabEvents: string[] = []
const promptResetScopes: Array<{ dir: string; id?: string } | undefined> = []
const contextItems: (ContextItem & { key: string })[] = []
const restoredContextScopes: Array<{ dir: string; id?: string } | undefined> = []
const promptSets: Array<{ prompt: Prompt; cursor?: number; scope?: { dir: string; id?: string } }> = []

let params: { dir?: string; id?: string; draftID?: string } = {}
let current = "/repo/worktree-a"
let root = "/repo/main"
let selected = "/repo/worktree-a"
let variant: string | undefined
let integration: string | undefined
let channel: { kind?: "acp" | "cli"; advisor: string; model?: string; mode?: string } | undefined
let localModel: { id: string; provider: { id: string } } | undefined = { id: "model", provider: { id: "provider" } }
let localAgent: { name: string } | undefined = { name: "agent" }
let sessionInfo:
  | {
      id: string
      channel?: {
        kind: "acp"
        advisor: "antigravity"
        model?: string
        acpSessionID?: string
      }
    }
  | undefined
let sessionCreateGate: { promise: Promise<void>; resolve: () => void } | undefined
let sessionCreateError: Error | undefined
let sessionCreateCalls = 0
const worktreeCreations: string[] = []
const taskMounts: string[] = []
const sentMessageIDs: string[] = []
const sentPartIDs: string[][] = []
let promptGate: Promise<void> | undefined
let abortGate: Promise<void> | undefined
let onPrompt: (() => void) | undefined
let onAbort: (() => void) | undefined
let onNavigate: (() => void) | undefined
let promptDirty = false
let shellFailure: Error | undefined
let queuedFailure: ((value: unknown) => void) | undefined
let connected = true
let draftOpen = true
let assignedID: string | undefined
const recoveries: string[] = []
const transportOwner = createSessionTransport()
let statusRefreshed: ((directory: string, reason: string) => void) | undefined

const promptValue: Prompt = [{ type: "text", content: "ls", start: 0, end: 2 }]

const clientFor = (directory: string, track = true) => {
  if (track) createdClients.push(directory)
  return {
    projectTask: {
      mount: async (input: { projectTaskMountInput: { taskID: string } }) => {
        taskMounts.push(input.projectTaskMountInput.taskID)
      },
    },
    session: {
      create: async (_parameters?: unknown, options?: { body?: SessionCreateBody }) => {
        sessionCreateCalls++
        await sessionCreateGate?.promise
        sessionCreateOptions.push({ directory, body: options?.body })
        if (sessionCreateError) throw sessionCreateError
        createdSessions.push(directory)
        return {
          data: {
            id: assignedID ?? options?.body?.id ?? `session-${createdSessions.length}`,
            title: `New session ${createdSessions.length}`,
          },
        }
      },
      shell: async () => {
        sentShell.push(directory)
        if (shellFailure) throw shellFailure
        return { data: undefined }
      },
      messages: async () => ({ data: messagePages[directory] ?? [] }),
      prompt: async () => ({ data: undefined }),
      promptAsync: async (input: { sessionID: string; messageID: string; parts: { id: string }[] }) => {
        sentMessageIDs.push(input.messageID)
        sentPartIDs.push(input.parts.map((part) => part.id))
        sentPrompts.push({ directory, sessionID: input.sessionID })
        onPrompt?.()
        await promptGate
        return { data: undefined }
      },
      flush: async (input: { sessionID: string }) => {
        flushedSessions.push({ directory, sessionID: input.sessionID })
        return { data: undefined }
      },
      command: async (input: { messageID?: string }) => {
        sentCommands.push({ directory, messageID: input.messageID })
        return { data: undefined }
      },
      abort: async (input: { sessionID: string; mode?: "full" | "pause" }) => {
        abortedSessions.push({ directory, sessionID: input.sessionID, ...(input.mode ? { mode: input.mode } : {}) })
        onAbort?.()
        await abortGate
        return { data: undefined }
      },
    },
    worktree: {
      create: async () => {
        worktreeCreations.push(directory)
        return { data: { directory: `${directory}/new` } }
      },
    },
  }
}

beforeAll(async () => {
  mock.module("@solidjs/router", () => ({
    useNavigate: () => (href: string) => {
      sessionTabEvents.push(`navigate:${href}`)
      onNavigate?.()
    },
    useParams: () => params,
  }))

  // The real module renders message parts (kobalte/solid-js/web client APIs
  // that cannot load under the test runner's SSR graph). Only the pure
  // markdown-input helper is used by submit.ts.
  mock.module("@opencode-ai/ui/message-part", () => ({
    userMessageMarkdownInput: () => undefined,
  }))

  mock.module("@opencode-ai/ui/context/marked", () => ({
    useMarked: () => ({}),
  }))

  mock.module("@opencode-ai/ui/markdown", () => ({
    prewarmMarkdown: () => Promise.resolve(false),
  }))

  mock.module("@opencode-ai/ui/toast", () => ({
    showToast: (input: { title?: string; description?: string }) => {
      toasts.push(input)
      return 0
    },
  }))

  mock.module("@opencode-ai/core/util/encode", () => ({
    base64Encode: (value: string) => value,
    base64Decode: (value: string) => value,
    checksum: (value: string) => value,
  }))

  mock.module("@/context/local", () => ({
    useLocal: () => ({
      model: {
        current: () => localModel,
        variant: { current: () => variant },
      },
      agent: {
        current: () => localAgent,
      },
      channel: { current: () => channel },
      session: {
        snapshot: () => ({ agent: localAgent?.name }),
        recoverDraft: () => undefined,
        promote(directory: string, sessionID: string) {
          promoted.push({ directory, sessionID })
        },
      },
    }),
  }))

  mock.module("@/context/permission", () => ({
    usePermission: () => ({
      enableAutoAccept(sessionID: string, directory: string) {
        enabledAutoAccept.push({ sessionID, directory })
      },
    }),
  }))

  mock.module("@/context/prompt", () => ({
    usePrompt: () => ({
      capture: () => {
        const route = { ...params }
        const composer = {
          revision: () => 0,
          dirty: () => promptDirty,
          current: () => promptValue,
          reset: (scope: { dir: string; id?: string }) => promptResetScopes.push(scope),
          set: (prompt: Prompt, cursor: number, scope: { dir: string; id?: string }) => promptSets.push({ prompt, cursor, scope }),
          context: {
            items: () => contextItems,
            remove: (key: string) => {
              const i = contextItems.findIndex((item) => item.key === key)
              if (i !== -1) contextItems.splice(i, 1)
            },
          },
          ready: { checkpoint: async () => {} },
        }
        return {
          connected: () => connected,
          visible: () => connected && route.dir === params.dir && route.id === params.id && route.draftID === params.draftID,
          retain: () => () => {},
          comments: { all: () => [] },
          outbox: { add: (draft: unknown, paused: boolean) => queuedFailure?.({ draft, options: { paused } }) },
          composer,
          destination: (scope: { dir: string; id?: string }) => ({
            release: () => {},
            value: {
              transport: () => transportOwner,
              queue: { empty: () => !promptDirty, save: async () => { recoveries.push(scope.id!) } },
              composer: {
                ...composer,
                restoreQueued(item: { parts: Prompt; items: typeof contextItems }) {
                  promptSets.push({ prompt: item.parts, scope })
                  for (const entry of item.items) {
                    if (contextItems.some((value) => value.key === entry.key)) continue
                    contextItems.push(entry)
                    restoredContextScopes.push(scope)
                  }
                },
              },
            },
          }),
        }
      },
      current: () => promptValue,
      dirty: () => promptDirty,
      reset: (scope?: { dir: string; id?: string }) => promptResetScopes.push(scope),
      set: (prompt: Prompt, cursor?: number, scope?: { dir: string; id?: string }) =>
        promptSets.push({ prompt, cursor, scope }),
      context: {
        add: (item: ContextItem & { key: string }, scope?: { dir: string; id?: string }) => {
          // Mirrors the real store: one chip per key.
          if (contextItems.some((entry) => entry.key === item.key)) return
          contextItems.push(item)
          restoredContextScopes.push(scope)
        },
        remove: (key: string) => {
          const index = contextItems.findIndex((item) => item.key === key)
          if (index >= 0) contextItems.splice(index, 1)
        },
        items: () => contextItems,
      },
    }),
  }))

  mock.module("@/context/layout", () => ({
    useLayout: () => ({
      sessionBar: {
        drafts: () => draftOpen ? [{ id: "draft-1", directory: current }] : [],
      },
    }),
  }))

  mock.module("@/context/session-tabs", () => ({
    useSessionTabs: () => ({
      ensureOpen: (tab: { directory: string; id: string }) => {
        sessionTabEvents.push(`ensure:${tab.directory}:${tab.id}`)
      },
      remove: (tab: { directory: string; id: string }, reason: string, options?: { navigate?: boolean }) => {
        sessionTabEvents.push(`remove:${tab.directory}:${tab.id}:${reason}:${options?.navigate}`)
      },
      promoteDraft: (tab: { directory: string; id: string }, draft: { id: string; directory: string }) => {
        sessionTabEvents.push(`promote:${tab.directory}:${tab.id}:${draft.id}:${draft.directory}`)
      },
      createDraft: (directory: string) => {
        sessionTabEvents.push(`draft:${directory}`)
        return { id: "draft-restored", directory }
      },
    }),
  }))

  mock.module("@/context/sdk", () => ({
    useSDK: () => {
      const sdk = {
        directory: current,
        client: clientFor(current, false),
        url: "http://localhost:4096",
        createClient(opts: any) {
          return clientFor(opts.directory)
        },
      }
      return sdk
    },
  }))

  mock.module("@/context/sync", () => ({
    useSync: () => ({
      project: { worktree: root },
      data: { command: availableCommands },
      session: {
        created: (input: { directory?: string; info: { id: string; title?: string } }) => {
          const directory = input.directory ?? current
          syncedDirectories.push(directory)
          storedSessions[directory] ??= []
          // session.created is an upsert keyed by session id (provisional seed
          // then authoritative create share one record).
          const index = storedSessions[directory].findIndex((item) => item.id === input.info.id)
          if (index >= 0) storedSessions[directory][index] = input.info
          else storedSessions[directory].push(input.info)
        },
        optimistic: {
          add: (value: {
            directory?: string
            sessionID?: string
            message: {
              id?: string
              agent: string
              model: { providerID: string; modelID: string }
              variant?: string
            }
          }) => {
            const seeded =
              !!value.directory &&
              !!value.sessionID &&
              !!storedSessions[value.directory]?.find((item) => item.id === value.sessionID)?.title
            // Optimistic items dedupe by message id (seeded add, then confirm).
            const index = optimistic.findIndex((item) => item.message.id === value.message.id)
            if (index >= 0) {
              optimistic[index] = value
              optimisticSeeded[index] = seeded
            } else {
              optimistic.push(value)
              optimisticSeeded.push(seeded)
            }
          },
          complete: () => undefined,
          remove: () => undefined,
        },
        evict: () => undefined,
      },
      set: () => undefined,
    }),
  }))

  mock.module("@/context/global-sync", () => ({
    useGlobalSync: () => ({
      session: {
        history,
        status: {
          set: () => undefined,
          refresh: async (directory: string, reason: string) => statusRefreshed?.(directory, reason),
        },
        todo: {
          set: () => undefined,
        },
        messages: {
          page: async ({ directory }: { directory: string }) => ({
            session: (messagePages[directory] ?? []).map((item) => item.info),
          }),
        },
      },
      child: (directory: string) => {
        syncedDirectories.push(directory)
        storedSessions[directory] ??= []
        return [
          { session: storedSessions[directory] },
          (...args: unknown[]) => {
            if (args[0] !== "session") return
            const next = args[1]
            if (typeof next === "function") {
              storedSessions[directory] = next(storedSessions[directory]) as Array<{ id: string; title?: string }>
              return
            }
            if (Array.isArray(next)) {
              storedSessions[directory] = next as Array<{ id: string; title?: string }>
            }
          },
        ]
      },
    }),
  }))

  mock.module("@/context/platform", () => ({
    usePlatform: () => ({
      fetch: fetch,
    }),
  }))

  mock.module("@/context/server", () => ({
    useServer: () => ({
      isLocal: () => true,
      current: integration ? { integration } : undefined,
    }),
  }))

  mock.module("@/context/language", () => ({
    useLanguage: () => ({
      t: (key: string) => key,
    }),
  }))

  const mod = await import("./submit")
  createPromptSubmit = mod.createPromptSubmit
  sendFollowupDraft = mod.sendFollowupDraft
})

afterAll(() => {
  mock.restore()
})

beforeEach(() => {
  for (const key of Object.keys(pendingSessionSubmissions.entries)) {
    pendingSessionSubmissions.finish(key)
    pendingSessionSubmissions.release(key)
  }
  createdClients.length = 0
  createdSessions.length = 0
  sessionCreateOptions.length = 0
  enabledAutoAccept.length = 0
  optimistic.length = 0
  optimisticSeeded.length = 0
  promoted.length = 0
  params = { dir: "/repo/worktree-a", draftID: "draft-1" }
  sentShell.length = 0
  sentCommands.length = 0
  availableCommands.length = 0
  sentPrompts.length = 0
  flushedSessions.length = 0
  abortedSessions.length = 0
  syncedDirectories.length = 0
  syncEvents.length = 0
  sessionTabEvents.length = 0
  promptResetScopes.length = 0
  contextItems.length = 0
  restoredContextScopes.length = 0
  promptSets.length = 0
  toasts.length = 0
  current = "/repo/worktree-a"
  root = "/repo/main"
  selected = "/repo/worktree-a"
  variant = undefined
  integration = undefined
  channel = undefined
  worktreeCreations.length = 0
  taskMounts.length = 0
  onNavigate = undefined
  promptDirty = false
  shellFailure = undefined
  queuedFailure = undefined
  connected = true
  draftOpen = true
  assignedID = undefined
  recoveries.length = 0
  statusRefreshed = undefined
  localModel = { id: "model", provider: { id: "provider" } }
  localAgent = { name: "agent" }
  sessionInfo = undefined
  sessionCreateGate = undefined
  sessionCreateError = undefined
  sessionCreateCalls = 0
  sentMessageIDs.length = 0
  sentPartIDs.length = 0
  promptGate = undefined
  onPrompt = undefined
  for (const key of Object.keys(storedSessions)) delete storedSessions[key]
  for (const key of Object.keys(messagePages)) delete messagePages[key]
})

describe("prompt submit worktree selection", () => {
  const newPromptSubmit = () =>
    createPromptSubmit({
      info: () => sessionInfo,
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: () => 2,
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      resetInputUndo: () => undefined,
      newSessionWorktree: () => selected,
    })

  test("keeps the first message pending on its draft until creation; duplicate submit is ignored", async () => {
    let resolve!: () => void
    sessionCreateGate = {
      promise: new Promise<void>((done) => {
        resolve = done
      }),
      resolve: () => resolve(),
    }
    const submit = newPromptSubmit()
    const event = { preventDefault() {} } as Event
    const operation = submit.handleSubmit(event)
    const key = pendingSessionKey("http://localhost:4096", current, "draft-1")
    const entry = pendingSessionSubmissions.entries[key]!
    expect(entry.phase).toBe("creating")
    expect(entry.parts.find((part) => part.type === "text")?.text).toBe("ls")
    expect(promptResetScopes).toEqual([{ dir: current, id: "draft-1" }])
    expect(createdSessions).toHaveLength(0)
    expect(sentPrompts).toHaveLength(0)
    expect(sessionTabEvents).toHaveLength(0)
    await submit.handleSubmit(event)
    await Bun.sleep(0)
    expect(sessionCreateCalls).toBe(1)
    expect(sessionTabEvents).toEqual([])
    expect(optimistic).toEqual([])
    sessionCreateGate.resolve()
    await operation
    await Bun.sleep(0)
    const createdID = sessionCreateOptions[0]!.body!.id!
    expect(sentMessageIDs).toEqual([entry.message.id])
    expect(optimistic).toHaveLength(1)
    expect(optimistic[0]).toMatchObject({ message: { id: entry.message.id }, sessionID: createdID })
    expect(sentPrompts).toEqual([{ directory: current, sessionID: createdID }])
    expect(pendingSessionSubmissions.entries[key]).toBeUndefined()
    expect(promptResetScopes).toHaveLength(1)
  })

  test("custom command submission releases the pending session entry once dispatched", async () => {
    availableCommands.push({ name: "plot" })
    promptValue.splice(0, promptValue.length, { type: "text", content: "/plot args", start: 0, end: 10 })
    try {
      const submit = newPromptSubmit()
      await submit.handleSubmit({ preventDefault() {} } as Event)
      await Bun.sleep(0)
      const key = pendingSessionKey("http://localhost:4096", current, "draft-1")
      expect(pendingSessionSubmissions.entries[key]).toBeUndefined()
      expect(sentCommands).toHaveLength(1)
    } finally {
      promptValue.splice(0, promptValue.length, { type: "text", content: "ls", start: 0, end: 2 })
    }
  })

  test("passes the selected external channel into the first session without changing its directory", async () => {
    channel = { advisor: "claude", model: "test-channel-model", mode: "plan" }
    await newPromptSubmit().handleSubmit({ preventDefault() {} } as Event)
    await Bun.sleep(0)
    expect(sessionCreateOptions).toEqual([
      {
        directory: current,
        body: {
          id: expect.stringMatching(/^ses_/),
          channel: { kind: "acp", advisor: "claude", model: "test-channel-model", mode: "plan" },
        },
      },
    ])
    expect(sentPrompts).toEqual([{ directory: current, sessionID: sessionCreateOptions[0]!.body!.id! }])
  })

  test("keeps the CLI transport and omits the default restricted mode on handoff", async () => {
    channel = { kind: "cli", advisor: "claude", mode: "restricted" }
    await newPromptSubmit().handleSubmit({ preventDefault() {} } as Event)
    await Bun.sleep(0)
    expect(sessionCreateOptions[0]?.body?.channel).toEqual({ kind: "cli", advisor: "claude" })
  })

  test("sends prompts on a loaded external channel session even when no local model is selected", async () => {
    params = { dir: current, id: "ses_loaded_external" }
    localModel = undefined
    localAgent = undefined
    sessionInfo = {
      id: "ses_loaded_external",
      channel: { kind: "acp", advisor: "antigravity", model: "gemini-4-neon", acpSessionID: "acp-123" },
    }
    await newPromptSubmit().handleSubmit({ preventDefault() {} } as Event)
    await Bun.sleep(0)
    expect(toasts).toEqual([])
    expect(sentPrompts).toEqual([{ directory: current, sessionID: "ses_loaded_external" }])
    expect(optimistic[0]?.message).toMatchObject({
      agent: "antigravity",
      model: { providerID: "external-antigravity", modelID: "gemini-4-neon" },
    })
  })

  test("sends prompts on a draft external channel session even when no local model is selected", async () => {
    localModel = undefined
    localAgent = undefined
    channel = { advisor: "antigravity", model: "gemini-4-neon" }
    await newPromptSubmit().handleSubmit({ preventDefault() {} } as Event)
    await Bun.sleep(0)
    expect(toasts).toEqual([])
    expect(sessionCreateOptions).toEqual([
      {
        directory: current,
        body: {
          id: expect.stringMatching(/^ses_/),
          channel: { kind: "acp", advisor: "antigravity", model: "gemini-4-neon" },
        },
      },
    ])
    expect(sentPrompts).toEqual([{ directory: current, sessionID: sessionCreateOptions[0]!.body!.id! }])
  })

  test("keeps the selected ACP channel when navigation clears the draft scope", async () => {
    channel = { advisor: "antigravity", model: "gemini-4-neon", mode: "plan" }
    onNavigate = () => {
      channel = undefined
    }
    await newPromptSubmit().handleSubmit({ preventDefault() {} } as Event)
    await Bun.sleep(0)
    expect(channel).toBeUndefined()
    expect(sessionCreateOptions[0]?.body?.channel).toEqual({
      kind: "acp",
      advisor: "antigravity",
      model: "gemini-4-neon",
      mode: "plan",
    })
    expect(sentPrompts).toEqual([{ directory: current, sessionID: sessionCreateOptions[0]!.body!.id! }])
  })

  test("mounts only the project task captured before leaving the submitted draft", async () => {
    setPendingProjectTaskMount(current, { taskID: "original" })
    onNavigate = () => setPendingProjectTaskMount(current, { taskID: "next-draft" })
    try {
      await newPromptSubmit().handleSubmit({ preventDefault() {} } as Event)
      expect(taskMounts).toEqual(["original"])
      expect(pendingProjectTaskMount(current).taskID).toBe("next-draft")
    } finally {
      setPendingProjectTaskMount(current, null)
    }
  })

  test("keeps a failed first message and retries once with the original message ID", async () => {
    channel = { advisor: "antigravity", model: "gemini-4-neon", mode: "plan" }
    sessionCreateError = new Error("create unavailable")
    const submit = newPromptSubmit()
    await submit.handleSubmit({ preventDefault() {} } as Event)
    const key = pendingSessionKey("http://localhost:4096", current, "draft-1")
    const entry = pendingSessionSubmissions.entries[key]!
    const messageID = entry.message.id
    expect(entry.phase).toBe("failed")
    expect(entry.error).toBe("create unavailable")
    expect(sentPrompts).toHaveLength(0)
    params = { dir: current, draftID: "draft-2" }
    channel = { advisor: "claude" }
    selected = root
    sessionCreateError = undefined
    entry.retry()
    entry.retry()
    await Bun.sleep(0)
    expect(sessionCreateCalls).toBe(2)
    expect(sessionCreateOptions[1]).toEqual(sessionCreateOptions[0])
    expect(sessionCreateOptions[1]?.body?.channel?.advisor).toBe("antigravity")
    expect(createdSessions).toHaveLength(1)
    expect(sentMessageIDs).toEqual([messageID])
    expect(optimistic).toHaveLength(1)
  })

  test("retries session creation in the already resolved new worktree", async () => {
    selected = "create"
    channel = { advisor: "antigravity" }
    sessionCreateError = new Error("create unavailable")
    await newPromptSubmit().handleSubmit({ preventDefault() {} } as Event)
    const key = pendingSessionKey("http://localhost:4096", current, "draft-1")
    const entry = pendingSessionSubmissions.entries[key]!
    const directory = `${root}/new`
    expect(entry.resolvedTarget).toEqual({ directory })
    expect(entry.phase).toBe("failed")
    selected = current
    channel = undefined
    sessionCreateError = undefined
    Worktree.ready(directory)
    entry.retry()
    await Bun.sleep(0)
    expect(worktreeCreations).toEqual([root])
    expect(sessionCreateOptions[1]).toEqual(sessionCreateOptions[0])
    expect(sentPrompts).toEqual([{ directory, sessionID: entry.message.sessionID }])
  })

  test("early new-session submit consumes chips before creation and the pending edit restores them", async () => {
    const file = { key: "file:/repo/a.md:undefined:undefined", type: "file" as const, path: "/repo/a.md" }
    contextItems.push(file)
    sessionCreateError = new Error("create unavailable")
    await newPromptSubmit().handleSubmit({ preventDefault() {} } as Event)
    const key = pendingSessionKey("http://localhost:4096", current, "draft-1")
    const entry = pendingSessionSubmissions.entries[key]!
    expect(entry.phase).toBe("failed")
    expect(contextItems).toEqual([])
    expect(promptResetScopes).toEqual([{ dir: current, id: "draft-1" }])
    expect(pendingSessionSubmissions.creating("http://localhost:4096", current, entry.message.sessionID)).toBe(true)
    expect(pendingSessionSubmissions.creating("http://localhost:4097", current, entry.message.sessionID)).toBe(false)
    entry.edit()
    await Bun.sleep(0)
    expect(sessionTabEvents).toEqual([])
    expect(pendingSessionSubmissions.creating("http://localhost:4096", current, entry.message.sessionID)).toBe(false)
    expect(contextItems).toEqual([file])
    expect(restoredContextScopes).toEqual([{ dir: current, id: "draft-1" }])
    expect(promptSets.at(-1)).toMatchObject({ prompt: promptValue, scope: { dir: current, id: "draft-1" } })
  })

  test("background first-message creation does not navigate away from a different draft", async () => {
    let resolve!: () => void
    sessionCreateGate = {
      promise: new Promise<void>((done) => {
        resolve = done
      }),
      resolve: () => resolve(),
    }
    const submit = newPromptSubmit()
    const operation = submit.handleSubmit({ preventDefault() {} } as Event)
    params.draftID = "draft-2"
    sessionCreateGate.resolve()
    await operation
    await Bun.sleep(0)
    const createdID = sessionCreateOptions[0]!.body!.id!
    expect(sessionTabEvents).toEqual([`promote:/repo/worktree-a:${createdID}:draft-1:/repo/worktree-a`])
    expect(promptResetScopes).toEqual([{ dir: current, id: "draft-1" }])
    expect(sentPrompts).toHaveLength(1)
    expect(pendingSessionSubmissions.get("http://localhost:4096", current, params)).toBeUndefined()
  })

  test("a failed send retries the existing session and keeps the same message and part IDs", async () => {
    onPrompt = () => {
      throw new Error("send unavailable")
    }
    const submit = newPromptSubmit()
    await submit.handleSubmit({ preventDefault() {} } as Event)
    const key = pendingSessionKey("http://localhost:4096", current, "draft-1")
    for (let attempt = 0; attempt < 100 && pendingSessionSubmissions.entries[key]?.phase !== "failed"; attempt++) {
      await Bun.sleep(10)
    }
    const entry = pendingSessionSubmissions.entries[key]!
    expect(entry.phase).toBe("failed")
    expect(createdSessions).toHaveLength(1)
    expect(pendingSessionSubmissions.creating("http://localhost:4096", current, entry.message.sessionID)).toBe(false)
    onPrompt = undefined
    entry.retry()
    expect(entry.phase).toBe("sending")
    entry.retry()
    await Bun.sleep(0)
    expect(sessionCreateCalls).toBe(1)
    expect(sentMessageIDs).toEqual([entry.message.id, entry.message.id])
    expect(sentPartIDs[1]).toEqual(sentPartIDs[0])
  })

  test("promotes a submitted draft in the background after the user opens another draft", async () => {
    const writes: string[] = []
    let resolve!: () => void
    sessionCreateGate = {
      promise: new Promise<void>((done) => {
        resolve = done
      }),
      resolve: () => resolve(),
    }
    const submit = createPromptSubmit({
      info: () => undefined,
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "shell",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => writes.push("mode"),
      setPopover: () => writes.push("popover"),
      resetInputUndo: () => writes.push("undo"),
      onNewSessionWorktreeReset: () => undefined,
      onSubmit: () => writes.push("submit"),
    })

    const submitted = submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)
    params.draftID = "draft-2"
    sessionCreateGate.resolve()
    await submitted

    expect(sessionTabEvents).toEqual(["promote:/repo/main:session-1:draft-1:/repo/worktree-a"])
    expect(writes).toEqual([])
    expect(promptResetScopes).toEqual([{ dir: "/repo/worktree-a", id: "draft-1" }])
  })

  test("routes main selection to the project root from a sandbox page", async () => {
    selected = "main"

    const submit = createPromptSubmit({
      info: () => undefined,
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "shell",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      resetInputUndo: () => undefined,
      newSessionWorktree: () => selected,
      onNewSessionWorktreeReset: () => undefined,
      onSubmit: () => undefined,
    })

    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)

    expect(createdClients).toEqual(["/repo/main"])
    expect(createdSessions).toEqual(["/repo/main"])
    expect(sentShell).toEqual(["/repo/main"])
    expect(promoted).toEqual([{ directory: "/repo/main", sessionID: "session-1" }])
    expect(sessionTabEvents).toEqual([
      "promote:/repo/main:session-1:draft-1:/repo/worktree-a",
      "navigate://repo/main/session/session-1",
    ])
  })

  test("keeps GenericAgent sessions on the extra-agent directory and sends selected cwd", async () => {
    integration = "genericagent"
    current = "/genericagent"
    root = "/genericagent"
    selected = "/repo/worktree-a"

    const submit = createPromptSubmit({
      info: () => undefined,
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "shell",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      resetInputUndo: () => undefined,
      newSessionWorktree: () => selected,
      onNewSessionWorktreeReset: () => undefined,
      onSubmit: () => undefined,
    })

    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)

    expect(createdClients).toEqual([])
    expect(createdSessions).toEqual(["/genericagent"])
    expect(sessionCreateOptions).toEqual([{ directory: "/genericagent", body: { cwd: "/repo/worktree-a" } }])
    expect(sentShell).toEqual(["/genericagent"])
    expect(promoted).toEqual([{ directory: "/genericagent", sessionID: "session-1" }])
  })

  test("reads the latest worktree accessor value per submit", async () => {
    const submit = createPromptSubmit({
      info: () => undefined,
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "shell",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      resetInputUndo: () => undefined,
      newSessionWorktree: () => selected,
      onNewSessionWorktreeReset: () => undefined,
      onSubmit: () => undefined,
    })

    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)
    selected = "/repo/worktree-b"
    await submit.handleSubmit(event)

    expect(createdClients).toEqual(["/repo/worktree-b"])
    expect(createdSessions).toEqual(["/repo/worktree-a", "/repo/worktree-b"])
    expect(sentShell).toEqual(["/repo/worktree-a", "/repo/worktree-b"])
    expect(syncedDirectories).toEqual(["/repo/worktree-a", "/repo/worktree-b", "/repo/worktree-b"])
    expect(promoted).toEqual([
      { directory: "/repo/worktree-a", sessionID: "session-1" },
      { directory: "/repo/worktree-b", sessionID: "session-2" },
    ])
    expect(syncedDirectories).toEqual(["/repo/worktree-a", "/repo/worktree-b", "/repo/worktree-b"])
  })

  test("applies auto-accept to newly created sessions", async () => {
    const submit = createPromptSubmit({
      info: () => undefined,
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => true,
      mode: () => "shell",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      resetInputUndo: () => undefined,
      newSessionWorktree: () => selected,
      onNewSessionWorktreeReset: () => undefined,
      onSubmit: () => undefined,
    })

    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)

    expect(enabledAutoAccept).toEqual([{ sessionID: "session-1", directory: "/repo/worktree-a" }])
  })

  test("includes the selected variant on optimistic prompts", async () => {
    params = { id: "session-1" }
    variant = "high"

    const submit = createPromptSubmit({
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      resetInputUndo: () => undefined,
      onSubmit: () => undefined,
    })

    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)

    expect(optimistic).toHaveLength(1)
    expect(optimistic[0]).toMatchObject({
      message: {
        agent: "agent",
        model: { providerID: "provider", modelID: "model", variant: "high" },
      },
    })
  })

  test("adds optimistic follow-up before marking the session busy", async () => {
    const ok = await sendFollowupDraft({
      client: clientFor("/repo/main", false) as never,
      globalSync: {
        session: {
          history,
          status: {
            set: (_directory: string, _sessionID: string, status: { type?: string }) => {
              syncEvents.push(`status:${status.type}`)
            },
          },
        },
      } as never,
      sync: {
        data: { command: [] },
        session: {
          optimistic: {
            add: () => syncEvents.push("optimistic:add"),
            remove: () => syncEvents.push("optimistic:remove"),
          },
        },
      } as never,
      draft: {
        sessionID: "session-1",
        sessionDirectory: "/repo/main",
        prompt: promptValue,
        context: [],
        agent: "agent",
        model: { providerID: "provider", modelID: "model" },
      },
      messageID: "message-1",
      optimisticBusy: true,
    })

    expect(ok).toBe(true)
    expect(syncEvents.slice(0, 2)).toEqual(["optimistic:add", "status:busy"])
  })

  test("shows the optimistic first message without inventing a session record", async () => {
    const submit = createPromptSubmit({
      info: () => undefined,
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      resetInputUndo: () => undefined,
      newSessionWorktree: () => selected,
      onNewSessionWorktreeReset: () => undefined,
      onSubmit: () => undefined,
    })

    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)

    // Insert the message immediately before publishing the confirmed session record.
    expect(storedSessions["/repo/worktree-a"]).toEqual([
      { id: sessionCreateOptions[0]!.body!.id!, title: "New session 1" },
    ])
    expect(optimisticSeeded).toEqual([false])
  })

  test("treats command send as delivered when message appears after request failure", async () => {
    messagePages["/repo/main"] = [{ info: { id: "message-1" } }]
    const err = new Error("Load failed")
    const commandOptimistic: Array<{
      parts: Array<{ text: string; synthetic?: boolean; metadata?: Record<string, unknown> }>
    }> = []
    const commandOptimisticCompleted: string[] = []
    const client = {
      session: {
        command: async () => {
          throw err
        },
        messages: async () => ({ data: messagePages["/repo/main"] ?? [] }),
      },
    }

    const ok = await sendFollowupDraft({
      client: client as never,
      globalSync: {
        session: {
          history,
          messages: {
            page: async () => ({ session: messagePages["/repo/main"].map((item) => item.info) }),
          },
          status: {
            set: () => undefined,
          },
        },
      } as never,
      sync: {
        data: { command: [{ name: "foo" }] },
        session: {
          optimistic: {
            add: (input: (typeof commandOptimistic)[number]) => commandOptimistic.push(input),
            complete: (input: { messageID: string }) => commandOptimisticCompleted.push(input.messageID),
            remove: () => undefined,
          },
        },
      } as never,
      draft: {
        sessionID: "session-1",
        sessionDirectory: "/repo/main",
        prompt: [{ type: "text", content: "/foo", start: 0, end: 4 }],
        context: [],
        agent: "agent",
        model: { providerID: "provider", modelID: "model" },
      },
      messageID: "message-1",
    })

    expect(ok).toBe(true)
    expect(toasts).toEqual([])
    expect(sentCommands).toEqual([])
    expect(commandOptimistic).toMatchObject([
      {
        parts: [
          { text: "/foo" },
          { text: "", synthetic: true, metadata: { kind: "command-injection", pending: true } },
        ],
      },
    ])
    expect(commandOptimisticCompleted).toEqual(["message-1"])
  })

  test("abort still reaches the backend when a local pending prompt exists", async () => {
    params = { id: "session-1" }

    const submit = createPromptSubmit({
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => true,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      resetInputUndo: () => undefined,
      onSubmit: () => undefined,
    })

    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)
    await submit.abort()

    expect(abortedSessions).toEqual([{ directory: "/repo/worktree-a", sessionID: "session-1" }])
  })

  const shellSubmit = () =>
    createPromptSubmit({
      info: () => undefined,
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "shell",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      resetInputUndo: () => undefined,
      onNewSessionWorktreeReset: () => undefined,
      onSubmit: () => undefined,
    })

  test("shell mode: concurrent double submit creates only one session", async () => {
    let resolve!: () => void
    sessionCreateGate = {
      promise: new Promise<void>((done) => {
        resolve = done
      }),
      resolve: () => resolve(),
    }
    const submit = shellSubmit()
    const event = { preventDefault() {} } as Event
    const first = submit.handleSubmit(event)
    const second = submit.handleSubmit(event)
    await Bun.sleep(0)
    expect(sessionCreateCalls).toBe(1)
    sessionCreateGate.resolve()
    await Promise.all([first, second])
    expect(sessionCreateCalls).toBe(1)
    expect(createdSessions).toHaveLength(1)
    expect(sentShell).toHaveLength(1)
  })

  test("same endpoint replacement during creation cannot dispatch an old first message", async () => {
    const gate = Promise.withResolvers<void>()
    sessionCreateGate = gate
    const sent = newPromptSubmit().handleSubmit({ preventDefault() {} } as Event)
    await Bun.sleep(0)
    expect(sessionTabEvents).toEqual([])
    connected = false
    pendingSessionSubmissions.invalidate("http://localhost:4096")
    gate.resolve()
    await sent
    expect(recoveries).toEqual(["draft-1"])
    expect(sessionTabEvents).toEqual([])
    expect(sentPrompts).toHaveLength(0)
    expect(pendingSessionSubmissions.get("http://localhost:4096", current, params)).toBeUndefined()
  })

  test("older servers assigning another ID only open the acknowledged session", async () => {
    assignedID = "server-assigned"
    await newPromptSubmit().handleSubmit({ preventDefault() {} } as Event)
    await Bun.sleep(0)
    expect(sessionTabEvents).toEqual([
      `promote:${current}:server-assigned:draft-1:${current}`,
      `navigate:/${current}/session/server-assigned`,
    ])
    expect(optimistic.map((item) => item.sessionID)).toEqual([assignedID])
    expect(sentPrompts).toEqual([{ directory: current, sessionID: assignedID }])
  })

  test("closing a draft during creation allows its send without reopening a tab", async () => {
    const gate = Promise.withResolvers<void>()
    sessionCreateGate = gate
    const sent = newPromptSubmit().handleSubmit({ preventDefault() {} } as Event)
    draftOpen = false
    params = { dir: current, draftID: "draft-2" }
    gate.resolve()
    await sent
    await Bun.sleep(0)
    expect(sessionTabEvents).toEqual([])
    expect(sentPrompts).toHaveLength(1)
  })

  test("a shell failure after promotion targets the created session, never another open draft", async () => {
    shellFailure = new Error("shell failed")
    const gate = Promise.withResolvers<void>()
    sessionCreateGate = gate
    const sent = shellSubmit().handleSubmit({ preventDefault() {} } as Event)
    params.draftID = "draft-2"
    gate.resolve()
    await sent
    expect(promptSets.at(-1)?.scope?.id).toBe("session-1")
    expect(promptSets.at(-1)?.prompt).toEqual(promptValue)
  })

  test("shell mode: the lock is released after completion", async () => {
    const submit = shellSubmit()
    const event = { preventDefault() {} } as Event
    await submit.handleSubmit(event)
    await submit.handleSubmit(event)
    expect(sessionCreateCalls).toBe(2)
  })

  test("resubmitting over a failed entry shows feedback and does not create again", async () => {
    channel = { advisor: "antigravity" }
    sessionCreateError = new Error("create unavailable")
    const submit = newPromptSubmit()
    await submit.handleSubmit({ preventDefault() {} } as Event)
    const key = pendingSessionKey("http://localhost:4096", current, "draft-1")
    expect(pendingSessionSubmissions.entries[key]?.phase).toBe("failed")
    expect(sessionCreateCalls).toBe(1)
    toasts.length = 0

    await submit.handleSubmit({ preventDefault() {} } as Event)

    expect(sessionCreateCalls).toBe(1)
    expect(toasts).toHaveLength(1)
    expect(toasts[0]?.description).toBe("create unavailable")
  })

  test("entry cleared during the warm window neither throws nor sends", async () => {
    const submit = newPromptSubmit()
    const key = pendingSessionKey("http://localhost:4096", current, "draft-1")
    const pending = submit.handleSubmit({ preventDefault() {} } as Event)
    expect(pendingSessionSubmissions.entries[key]).toBeDefined()
    pendingSessionSubmissions.finish(key)

    await expect(pending).resolves.toBeUndefined()

    // Creation already started on submit; nothing is shown or sent for it.
    expect(sentPrompts).toHaveLength(0)
    expect(optimistic).toHaveLength(0)
    expect(sessionTabEvents).toEqual([])
    expect(pendingSessionSubmissions.entries[key]).toBeUndefined()
  })
})

describe("prompt submit intervene", () => {
  test("rapid stop orders send acknowledgement, stop completion and next send", async () => {
    params = { id: "session-9" }
    const sent = Promise.withResolvers<void>()
    const acknowledged = Promise.withResolvers<void>()
    const abortStarted = Promise.withResolvers<void>()
    const abortFinished = Promise.withResolvers<void>()
    const nextSent = Promise.withResolvers<void>()
    promptGate = acknowledged.promise
    abortGate = abortFinished.promise
    onPrompt = sent.resolve
    onAbort = abortStarted.resolve
    const submit = createPromptSubmit(baseInput({ working: () => false }))
    try {
      await submit.handleSubmit({ preventDefault() {} } as Event, { intervene: true })
      await sent.promise
      const firstStop = submit.abort()
      expect(submit.abort()).toBe(firstStop)
      onPrompt = nextSent.resolve
      await submit.handleSubmit({ preventDefault() {} } as Event, { intervene: true })
      expect(abortedSessions).toHaveLength(0)
      expect(sentPrompts).toHaveLength(1)
      acknowledged.resolve()
      await abortStarted.promise
      expect(sentPrompts).toHaveLength(1)
      abortFinished.resolve()
      await firstStop
      await nextSent.promise
      expect(abortedSessions).toHaveLength(1)
      expect(sentPrompts).toHaveLength(2)
    } finally {
      acknowledged.resolve()
      abortFinished.resolve()
      promptGate = undefined
      abortGate = undefined
      onPrompt = undefined
      onAbort = undefined
    }
  })
  const baseInput = (overrides?: Partial<Parameters<typeof createPromptSubmit>[0]>) => ({
    info: () => ({ id: "session-9" }),
    imageAttachments: () => [],
    commentCount: () => 0,
    autoAccept: () => false,
    mode: () => "normal" as const,
    working: () => true,
    editor: () => undefined,
    queueScroll: () => undefined,
    promptLength: (value: Prompt) =>
      value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
    addToHistory: () => undefined,
    resetHistoryNavigation: () => undefined,
    setMode: () => undefined,
    setPopover: () => undefined,
    resetInputUndo: () => undefined,
    shouldQueue: () => true,
    onQueue: () => undefined,
    onSubmit: () => undefined,
    ...overrides,
  })

  test("keeps an interrupted send paused when a newer draft owns the composer", async () => {
    params = { dir: current, id: "session-9" }
    const request = Promise.withResolvers<void>()
    const sent = Promise.withResolvers<void>()
    const queued = Promise.withResolvers<unknown>()
    queuedFailure = queued.resolve
    promptGate = request.promise
    onPrompt = sent.resolve
    const submit = createPromptSubmit(baseInput({
      shouldQueue: () => false,
      onQueue: (draft, options) => queued.resolve({ draft, options }),
    }))
    await submit.handleSubmit({ preventDefault() {} } as Event)
    await sent.promise
    promptDirty = true
    request.reject(new LocalBackendUnavailableError("Restarting"))

    expect(await queued.promise).toMatchObject({
      draft: { sessionID: "session-9", prompt: [{ type: "text", content: "ls" }] },
      options: { paused: true },
    })
    expect(promptSets).toHaveLength(0)
    expect(sentPrompts).toHaveLength(1)
  })

  test("confirms a persisted interrupted send and refreshes status after releasing pending state", async () => {
    params = { dir: current, id: "session-9" }
    const request = Promise.withResolvers<void>()
    const sent = Promise.withResolvers<void>()
    const refreshed = Promise.withResolvers<[string, string]>()
    promptGate = request.promise
    onPrompt = sent.resolve
    statusRefreshed = (...args) => refreshed.resolve(args)
    const submit = createPromptSubmit(baseInput({ shouldQueue: () => false }))
    await submit.handleSubmit({ preventDefault() {} } as Event)
    await sent.promise
    messagePages[current] = [{ info: { id: sentMessageIDs[0] } }]
    request.reject(new LocalBackendUnavailableError("Restarting"))

    expect(await refreshed.promise).toEqual([current, "server-connected"])
    expect(promptSets).toHaveLength(0)
    expect(sentPrompts).toHaveLength(1)
  })

  const reference = {
    key: "ref",
    type: "session" as const,
    sessionID: "ses_source",
    directory: "/source",
    title: "Source",
    summary: "Context",
    updatedAt: 1700000000000,
  }

  test("consumes a reference on send and restores it to the original draft on failure", async () => {
    params = { dir: "/repo/worktree-a", id: "session-9" }
    contextItems.push(reference)
    const gate = Promise.withResolvers<void>()
    promptGate = gate.promise
    const submit = createPromptSubmit(baseInput({ working: () => false, shouldQueue: () => false }))
    try {
      await submit.handleSubmit({ preventDefault() {} } as Event)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(contextItems).toEqual([])
      params = { dir: "/another", id: "session-10" }
      gate.reject(new Error("test send failure"))
      // Failed sends check server delivery for 550 ms before restoring a draft.
      await new Promise((resolve) => setTimeout(resolve, 650))
      expect(contextItems).toEqual([reference])
      expect(restoredContextScopes).toEqual([{ dir: "/repo/worktree-a", id: "session-9" }])
    } finally {
      gate.resolve()
      promptGate = undefined
    }
  })

  test("consumes plain file chips on send and restores them on failure", async () => {
    params = { dir: "/repo/worktree-a", id: "session-9" }
    const file = { key: "file:/repo/a.md:undefined:undefined", type: "file" as const, path: "/repo/a.md" }
    contextItems.push(file)
    const gate = Promise.withResolvers<void>()
    promptGate = gate.promise
    const submit = createPromptSubmit(baseInput({ working: () => false, shouldQueue: () => false }))
    try {
      await submit.handleSubmit({ preventDefault() {} } as Event)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(contextItems).toEqual([])
      gate.reject(new Error("test send failure"))
      await new Promise((resolve) => setTimeout(resolve, 650))
      expect(contextItems).toEqual([file])
    } finally {
      gate.resolve()
      promptGate = undefined
    }
  })
  describe("attachments per route", () => {
    const scope = { dir: "/repo/worktree-a", id: "session-9" }
    const file = { key: "file:/repo/a.md:undefined:undefined", type: "file" as const, path: "/repo/a.md" }
    const selection = {
      key: "file:/repo/b.md:1:3",
      type: "file" as const,
      path: "/repo/b.md",
      selection: { startLine: 1, startChar: 0, endLine: 3, endChar: 0 },
    }
    const comment = {
      key: "file:/repo/c.md:2:2:c=cm-1",
      type: "file" as const,
      path: "/repo/c.md",
      selection: { startLine: 2, startChar: 0, endLine: 2, endChar: 0 },
      comment: "check this",
      commentID: "cm-1",
    }
    const image = { type: "image" as const, id: "img-1", filename: "a.png", mime: "image/png", dataUrl: "data:x" }
    const withPrompt = async (text: string, run: () => Promise<void>) => {
      const original = promptValue.slice()
      promptValue.splice(0, promptValue.length, { type: "text", content: text, start: 0, end: text.length })
      try {
        await run()
      } finally {
        promptValue.splice(0, promptValue.length, ...original)
      }
    }

    test("prompt route consumes every chip kind and restores them all on failure", async () => {
      params = { ...scope }
      contextItems.push(file, selection, comment, reference)
      const gate = Promise.withResolvers<void>()
      promptGate = gate.promise
      const submit = createPromptSubmit(
        baseInput({ working: () => false, shouldQueue: () => false, imageAttachments: () => [image] }),
      )
      try {
        await submit.handleSubmit({ preventDefault() {} } as Event)
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(contextItems).toEqual([])
        expect(promptResetScopes).toEqual([scope])
        gate.reject(new Error("test send failure"))
        await new Promise((resolve) => setTimeout(resolve, 650))
        expect(contextItems).toEqual([file, selection, comment, reference])
        expect(restoredContextScopes).toEqual([scope, scope, scope, scope])
        expect(promptSets.at(-1)).toMatchObject({ prompt: promptValue, scope })
      } finally {
        gate.resolve()
        promptGate = undefined
      }
    })

    test("queued prompt draft carries the file chip and clears it from the composer", async () => {
      params = { ...scope }
      contextItems.push(file)
      const queued: { context: ContextItem[] }[] = []
      const submit = createPromptSubmit(baseInput({ onQueue: (draft) => queued.push(draft) }))
      await submit.handleSubmit({ preventDefault() {} } as Event)
      expect(queued[0]?.context).toEqual([file])
      expect(contextItems).toEqual([])
      expect(promptResetScopes).toEqual([scope])
    })

    test("slash command keeps file chips, resets the prompt and sends through session.command", async () => {
      params = { ...scope }
      availableCommands.push({ name: "foo" })
      contextItems.push(file)
      await withPrompt("/foo x", async () => {
        const submit = createPromptSubmit(baseInput({ working: () => false, shouldQueue: () => false }))
        await submit.handleSubmit({ preventDefault() {} } as Event)
        await Bun.sleep(0)
      })
      expect(sentCommands).toHaveLength(1)
      expect(sentPrompts).toEqual([])
      expect(contextItems).toEqual([file])
      expect(promptResetScopes).toEqual([scope])
    })

    test("queued slash command draft carries no chips and leaves them in the composer", async () => {
      params = { ...scope }
      availableCommands.push({ name: "foo" })
      contextItems.push(file)
      const queued: { context: ContextItem[] }[] = []
      await withPrompt("/foo x", async () => {
        const submit = createPromptSubmit(baseInput({ onQueue: (draft) => queued.push(draft) }))
        await submit.handleSubmit({ preventDefault() {} } as Event)
      })
      expect(queued).toHaveLength(1)
      expect(queued[0]?.context).toEqual([])
      expect(contextItems).toEqual([file])
    })

    test("shell submit keeps chips and images and clears only the text", async () => {
      params = { ...scope }
      contextItems.push(file)
      const submit = createPromptSubmit(
        baseInput({
          mode: () => "shell" as const,
          working: () => false,
          shouldQueue: () => false,
          imageAttachments: () => [image],
        }),
      )
      await submit.handleSubmit({ preventDefault() {} } as Event)
      await Bun.sleep(0)
      expect(sentShell).toHaveLength(1)
      expect(contextItems).toEqual([file])
      expect(promptResetScopes).toEqual([])
      expect(promptSets.at(-1)).toEqual({
        prompt: [{ type: "text", content: "", start: 0, end: 0 }, image],
        cursor: 0,
        scope,
      })
    })
  })

  test("preserves references in queued drafts", async () => {
    params = { dir: "/repo/worktree-a", id: "session-9" }
    contextItems.push(reference)
    const queued: { context: ContextItem[] }[] = []
    const submit = createPromptSubmit(baseInput({ onQueue: (draft) => queued.push(draft) }))
    await submit.handleSubmit({ preventDefault() {} } as Event)
    expect(queued[0]?.context).toEqual([reference])
    expect(contextItems).toEqual([])
  })

  test("preserves inline session snapshots in queued drafts", async () => {
    params = { dir: "/repo/worktree-a", id: "session-9" }
    const original = promptValue.slice()
    const capsule = { type: "session" as const, reference, content: "@Source", start: 0, end: 7 }
    promptValue.splice(0, promptValue.length, capsule)
    try {
      const queued: Array<{ prompt: Prompt; context: ContextItem[] }> = []
      const submit = createPromptSubmit(baseInput({ onQueue: (draft) => queued.push(draft) }))
      await submit.handleSubmit({ preventDefault() {} } as Event)
      expect(queued[0]?.prompt).toEqual([capsule])
      expect(queued[0]?.context).toEqual([])
    } finally {
      promptValue.splice(0, promptValue.length, ...original)
    }
  })

  test("rejects slash-command followups with inline session references rather than dropping context", async () => {
    await expect(
      sendFollowupDraft({
        client: clientFor("/repo/main", false) as never,
        globalSync: {} as never,
        sync: { data: { command: [{ name: "foo" }] } } as never,
        draft: {
          sessionID: "session-9",
          sessionDirectory: "/repo/main",
          prompt: [
            { type: "text", content: "/foo ", start: 0, end: 5 },
            { type: "session", reference, content: "@Source", start: 5, end: 12 },
          ],
          context: [],
          agent: "agent",
          model: { providerID: "provider", modelID: "model" },
        },
      }),
    ).rejects.toThrow("Session references require a regular prompt")
    expect(sentCommands).toEqual([])
  })

  test("transforms only the submitted draft text while preserving queued prompt content", async () => {
    params = { id: "session-9", dir: "/repo/worktree-a" }
    const queued: Array<{ prompt: Prompt }> = []
    const submit = createPromptSubmit(
      baseInput({
        transformPromptText: (text) => `initialized: ${text}`,
        onQueue: (draft) => queued.push(draft),
      }),
    )

    await submit.handleSubmit({ preventDefault() {} } as Event)

    expect(queued[0]?.prompt).toEqual([{ type: "text", content: "initialized: ls", start: 0, end: 15 }])
  })

  test("intervene bypasses the queue, posts immediately and flushes the session", async () => {
    params = { dir: "/repo/worktree-a", id: "session-9" }
    const queued: unknown[] = []
    const submit = createPromptSubmit(baseInput({ onQueue: (draft) => queued.push(draft) }))

    const event = { preventDefault: () => undefined } as unknown as Event
    await submit.handleSubmit(event, { intervene: true })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(queued).toEqual([])
    expect(sentPrompts).toEqual([{ directory: "/repo/worktree-a", sessionID: "session-9" }])
    expect(flushedSessions).toEqual([{ directory: "/repo/worktree-a", sessionID: "session-9" }])
    expect(abortedSessions).toEqual([])
  })

  test("regular submit while busy still honors the queue and never flushes", async () => {
    params = { dir: "/repo/worktree-a", id: "session-9" }
    const queued: unknown[] = []
    const submit = createPromptSubmit(
      baseInput({
        onQueue: (draft) => queued.push(draft),
      }),
    )

    const event = { preventDefault: () => undefined } as unknown as Event
    await submit.handleSubmit(event)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(queued).toHaveLength(1)
    expect(sentPrompts).toEqual([])
    expect(flushedSessions).toEqual([])
  })

  test("keeps a local followup draft separate from the server execution queue", async () => {
    params = { dir: "/repo/worktree-a", id: "session-9" }
    const execution = { revision: 8, queuedUserMessageIDs: ["server-queued"] }
    const running = () => working({ type: "busy", execution }, undefined)
    const queued: Prompt[] = []
    const submit = createPromptSubmit(
      baseInput({ working: running, shouldQueue: running, onQueue: (draft) => queued.push(draft.prompt) }),
    )

    await submit.handleSubmit({ preventDefault() {} } as Event)

    expect(queued).toEqual([[{ type: "text", content: "ls", start: 0, end: 2 }]])
    expect(execution.queuedUserMessageIDs).toEqual(["server-queued"])
    expect(sentPrompts).toEqual([])
  })

  test("the stop button never sends or queues a nonempty draft", async () => {
    params = { dir: "/repo/worktree-a", id: "session-9" }
    const queued: unknown[] = []
    const submit = createPromptSubmit(baseInput({ onQueue: (draft) => queued.push(draft) }))
    await submit.handlePrimaryAction({ preventDefault() {} } as Event, "stop")
    expect(abortedSessions).toEqual([{ directory: "/repo/worktree-a", sessionID: "session-9" }])
    expect(sentPrompts).toEqual([])
    expect(sentCommands).toEqual([])
    expect(queued).toEqual([])
    expect(promptValue[0]).toMatchObject({ content: "ls" })
  })

  test("a displayed stop action remains stop even if streaming just finished", async () => {
    params = { dir: "/repo/worktree-a", id: "session-9" }
    const submit = createPromptSubmit(baseInput({ working: () => false }))
    await submit.handlePrimaryAction({ preventDefault() {} } as Event, "stop")
    expect(abortedSessions).toEqual([{ directory: "/repo/worktree-a", sessionID: "session-9" }])
    expect(sentPrompts).toEqual([])
  })

  test("abort forwards explicit pause and full modes", async () => {
    params = { dir: "/repo/worktree-a", id: "session-9" }
    const submit = createPromptSubmit(baseInput())
    await submit.abort(undefined, { mode: "pause" })
    await submit.abort(undefined, { mode: "full" })
    expect(abortedSessions).toEqual([
      { directory: "/repo/worktree-a", sessionID: "session-9", mode: "pause" },
      { directory: "/repo/worktree-a", sessionID: "session-9", mode: "full" },
    ])
  })

  test("full stop escalates and supersedes an in-flight pause abort", async () => {
    params = { dir: "/repo/worktree-a", id: "session-9" }
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    let calls = 0
    abortGate = gate.promise
    onAbort = () => {
      calls++
      if (calls === 1) started.resolve()
    }
    const submit = createPromptSubmit(baseInput())
    try {
      const pauseOp = submit.abort(undefined, { mode: "pause" })
      await started.promise
      const fullOp = submit.abort(undefined, { mode: "full" })
      expect(fullOp).not.toBe(pauseOp)
      gate.resolve()
      await Promise.all([pauseOp, fullOp])
      expect(abortedSessions).toEqual([
        { directory: "/repo/worktree-a", sessionID: "session-9", mode: "pause" },
        { directory: "/repo/worktree-a", sessionID: "session-9", mode: "full" },
      ])
    } finally {
      gate.resolve()
      abortGate = undefined
      onAbort = undefined
    }
  })

  test("abort awaits onAbort hook before sending POST /abort", async () => {
    params = { dir: "/repo/worktree-a", id: "session-9" }
    const order: string[] = []
    onAbort = () => order.push("post-abort")
    const submit = createPromptSubmit(
      baseInput({
        onAbort: async () => {
          order.push("onAbort-start")
          await Promise.resolve()
          order.push("onAbort-end")
        },
      }),
    )
    try {
      await submit.abort()
      expect(order).toEqual(["onAbort-start", "onAbort-end", "post-abort"])
    } finally {
      onAbort = undefined
    }
  })
})
