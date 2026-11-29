import type { Message, Part, Session } from "@opencode-ai/sdk/v2/client"
import { showToast } from "@opencode-ai/ui/toast"
import { useMarked } from "@opencode-ai/ui/context/marked"
import { prewarmMarkdown } from "@opencode-ai/ui/markdown"
import { userMessageMarkdownInput } from "@opencode-ai/ui/message-part"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { useNavigate, useParams } from "@solidjs/router"
import { batch, type Accessor } from "solid-js"
import { useGlobalSync } from "@/context/global-sync"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useSessionTabs } from "@/context/session-tabs"
import { useLocal } from "@/context/local"
import { usePermission } from "@/context/permission"
import { type ContextItem, type ImageAttachmentPart, type Prompt, usePrompt } from "@/context/prompt"
import { useServer } from "@/context/server"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { Identifier } from "@/utils/id"
import { Worktree as WorktreeState } from "@/utils/worktree"
import { buildRequestParts } from "./build-request-parts"
import { promptText } from "./prompt-text"
import { setCursorPosition } from "./editor-dom"
import { mayFocusComposer } from "./composer-boundary"
import { formatServerError } from "@/utils/server-errors"
import { sessionHookControlCommand, sessionHookControlInput } from "@/pages/session/session-hook-controls"
import { takePendingProjectTaskMount } from "@/components/session/pending-project-task-mount"
import { setSessionStatusPending } from "@/context/global-sync/session-status-refresh"
import { pendingSessionKey, pendingSessionSubmissions, sessionCreating } from "./pending-session"

type PendingPrompt = {
  abort: AbortController
  cleanup: VoidFunction
}

const pending = new Map<string, PendingPrompt>()
const dispatching = new Map<string, Promise<boolean>>()
const stopping = new Map<string, Promise<void>>()

export type FollowupDraft = {
  sessionID: string
  sessionDirectory: string
  prompt: Prompt
  context: (ContextItem & { key: string })[]
  agent: string
  model: { providerID: string; modelID: string }
  variant?: string
  gptProBackground?: boolean
  /** Session runs on an external ACP channel; "/name" text belongs to the agent, not OpenCode commands. */
  channel?: { advisor: string }
}

type FollowupSendInput = {
  client: ReturnType<typeof useSDK>["client"]
  globalSync: ReturnType<typeof useGlobalSync>
  sync: ReturnType<typeof useSync>
  draft: FollowupDraft
  messageID?: string
  optimisticBusy?: boolean
  before?: () => Promise<boolean> | boolean
  prepared?: ReturnType<typeof buildRequestParts> & { message: Message }
}

function errorName(err: unknown) {
  if (!err || typeof err !== "object") return
  const value = err as { name?: unknown }
  return typeof value.name === "string" ? value.name : undefined
}

// Optimistically mark the in-flight assistant turn as finished locally so the
// timeline stops rendering it as streaming before the server confirms. Shared
// by the composer abort and the queued-prompt flush (both interrupt the run).
export function finalizeRunningAssistantLocally(input: {
  globalSync: ReturnType<typeof useGlobalSync>
  directory: string
  sessionID: string
}) {
  const [, setStore] = input.globalSync.child(input.directory)
  input.globalSync.session.todo.set(input.directory, input.sessionID, [])
  input.globalSync.session.status.set(input.directory, input.sessionID, { type: "idle" })
  let completed: string | undefined
  setStore("message", input.sessionID, (list) => {
    if (!list?.length) return list
    const lastIdx = list.length - 1
    const last = list[lastIdx]
    if (!last || last.role !== "assistant" || typeof last.time.completed === "number") return list
    completed = last.id
    const next = list.slice()
    next[lastIdx] = { ...last, time: { ...last.time, completed: Date.now() } }
    return next
  })
  return completed
}

function aborted(err: unknown) {
  const name = errorName(err)
  if (name === "AbortError" || name === "MessageAbortedError") return true
  const msg = formatServerError(err).toLowerCase()
  return msg.includes("operation was aborted")
}

async function delivered(
  globalSync: ReturnType<typeof useGlobalSync>,
  directory: string,
  sessionID: string,
  messageID: string,
) {
  const found = (items: { id: string }[] | undefined) => items?.some((item) => item.id === messageID) ?? false
  for (const ms of [0, 150, 400]) {
    if (ms) await new Promise((resolve) => setTimeout(resolve, ms))
    const page = await globalSync.session.messages.page({ directory, sessionID, limit: 20 }).catch(() => undefined)
    if (found(page?.session)) return true
  }
  return false
}

const draftText = (prompt: Prompt) => promptText(prompt)

const draftImages = (prompt: Prompt) => prompt.filter((part): part is ImageAttachmentPart => part.type === "image")

function addOptimisticCommandMessage(input: {
  sync: ReturnType<typeof useSync>
  directory: string
  sessionID: string
  messageID: string
  command: string
  arguments: string
  source?: string
  agent: string
  model: { providerID: string; modelID: string }
  variant?: string
}) {
  const invocation = ["/" + input.command, input.arguments.trim()].filter(Boolean).join(" ")
  const message: Message = {
    id: input.messageID,
    sessionID: input.sessionID,
    role: "user",
    time: { created: Date.now() },
    agent: input.agent,
    model: { ...input.model, variant: input.variant },
  }
  const parts: Part[] = [
    {
      id: Identifier.ascending("part"),
      sessionID: input.sessionID,
      messageID: input.messageID,
      type: "text",
      text: invocation,
      ignored: true,
      metadata: { kind: "command-invocation", command: input.command, source: input.source },
    },
    {
      id: Identifier.ascending("part"),
      sessionID: input.sessionID,
      messageID: input.messageID,
      type: "text",
      text: "",
      synthetic: true,
      metadata: { kind: "command-injection", command: input.command, source: input.source, pending: true },
    },
  ]

  input.sync.session.optimistic.add({
    directory: input.directory,
    sessionID: input.sessionID,
    message,
    parts,
  })
}

function completeOptimisticCommandMessage(input: {
  sync: ReturnType<typeof useSync>
  directory: string
  sessionID: string
  messageID: string
}) {
  input.sync.session.optimistic.complete(input)
}

function removeOptimisticCommandMessage(input: {
  sync: ReturnType<typeof useSync>
  directory: string
  sessionID: string
  messageID: string
}) {
  input.sync.session.optimistic.remove(input)
}

const submitMeasureSummary = () =>
  performance
    .getEntriesByType("measure")
    .filter((e) => e.name.startsWith("submit:"))
    .map((e) => `${e.name.replace("submit:", "")}=${Math.round(e.duration)}ms`)
    .join(" ")

export async function sendFollowupDraft(input: FollowupSendInput) {
  const pendingToken = input.messageID ?? Identifier.ascending("message")
  const text = draftText(input.draft.prompt)
  const images = draftImages(input.draft.prompt)
  const setBusy = () => {
    if (!input.optimisticBusy) return
    setSessionStatusPending(input.draft.sessionDirectory, input.draft.sessionID, true, pendingToken)
    input.globalSync.session.status.set(input.draft.sessionDirectory, input.draft.sessionID, { type: "busy" })
  }

  const setIdle = () => {
    if (!input.optimisticBusy) return
    setSessionStatusPending(input.draft.sessionDirectory, input.draft.sessionID, false, pendingToken)
    input.globalSync.session.status.set(input.draft.sessionDirectory, input.draft.sessionID, { type: "idle" })
  }

  const setAccepted = () => {
    if (!input.optimisticBusy) return
    setSessionStatusPending(input.draft.sessionDirectory, input.draft.sessionID, false, pendingToken)
  }

  const wait = async () => {
    const ok = await input.before?.()
    if (ok === false) return false
    return true
  }

  const [head, ...tail] = text.split(" ")
  const cmd = head?.startsWith("/") ? head.slice(1) : undefined
  const customCommand = cmd && !input.draft.channel && input.sync.data.command.find((item) => item.name === cmd)
  if (cmd && customCommand) {
    if (
      input.draft.context.some((item) => item.type === "session") ||
      input.draft.prompt.some((part) => part.type === "session")
    ) {
      throw new Error("Session references require a regular prompt, not a slash command.")
    }
    const messageID = input.messageID ?? Identifier.ascending("message")
    batch(() => {
      setBusy()
      addOptimisticCommandMessage({
        sync: input.sync,
        directory: input.draft.sessionDirectory,
        sessionID: input.draft.sessionID,
        messageID,
        command: cmd,
        arguments: tail.join(" "),
        source: customCommand.source,
        agent: input.draft.agent,
        model: input.draft.model,
        variant: input.draft.variant,
      })
    })
    try {
      if (!(await wait())) {
        setIdle()
        removeOptimisticCommandMessage({
          sync: input.sync,
          directory: input.draft.sessionDirectory,
          sessionID: input.draft.sessionID,
          messageID,
        })
        return false
      }

      await input.globalSync.session.history.send(input.draft.sessionDirectory, input.draft.sessionID, () =>
        input.client.session.command({
          sessionID: input.draft.sessionID,
          messageID,
          command: cmd,
          arguments: tail.join(" "),
          agent: input.draft.agent,
          model: `${input.draft.model.providerID}/${input.draft.model.modelID}`,
          variant: input.draft.variant,
          parts: images.map((attachment) => ({
            id: Identifier.ascending("part"),
            type: "file" as const,
            mime: attachment.mime,
            url: attachment.dataUrl,
            filename: attachment.filename,
          })),
        }),
      )
      completeOptimisticCommandMessage({
        sync: input.sync,
        directory: input.draft.sessionDirectory,
        sessionID: input.draft.sessionID,
        messageID,
      })
      setAccepted()
      return true
    } catch (err) {
      if (await delivered(input.globalSync, input.draft.sessionDirectory, input.draft.sessionID, messageID)) {
        completeOptimisticCommandMessage({
          sync: input.sync,
          directory: input.draft.sessionDirectory,
          sessionID: input.draft.sessionID,
          messageID,
        })
        setAccepted()
        return true
      }
      setIdle()
      removeOptimisticCommandMessage({
        sync: input.sync,
        directory: input.draft.sessionDirectory,
        sessionID: input.draft.sessionID,
        messageID,
      })
      throw err
    }
  }

  const messageID = input.messageID ?? Identifier.ascending("message")
  const { requestParts, optimisticParts } =
    input.prepared ??
    buildRequestParts({
      prompt: input.draft.prompt,
      context: input.draft.context,
      images,
      text,
      sessionID: input.draft.sessionID,
      messageID,
      sessionDirectory: input.draft.sessionDirectory,
      gptProBackground: input.draft.gptProBackground,
    })

  const message: Message = input.prepared?.message ?? {
    id: messageID,
    sessionID: input.draft.sessionID,
    role: "user",
    time: { created: Date.now() },
    agent: input.draft.agent,
    model: { ...input.draft.model, variant: input.draft.variant },
  }

  const add = () =>
    input.sync.session.optimistic.add({
      directory: input.draft.sessionDirectory,
      sessionID: input.draft.sessionID,
      message,
      parts: optimisticParts,
    })

  const remove = () =>
    input.sync.session.optimistic.remove({
      directory: input.draft.sessionDirectory,
      sessionID: input.draft.sessionID,
      messageID,
    })

  performance.mark("submit:optimistic-add:start")
  // Batch message + busy so the timeline never renders the user bubble without
  // the sticky "Sending" row (or vice versa) on separate frames.
  batch(() => {
    if (!input.prepared) add()
    setBusy()
  })
  performance.mark("submit:optimistic-add:end")
  performance.measure("submit:optimistic-add", "submit:optimistic-add:start", "submit:optimistic-add:end")

  try {
    if (!(await wait())) {
      setIdle()
      remove()
      return false
    }

    performance.mark("submit:http-send:start")
    console.debug("[prompt-submit]", {
      stage: "request-start",
      sessionID: input.draft.sessionID,
      directory: input.draft.sessionDirectory,
      messageID,
    })
    await input.globalSync.session.history.send(input.draft.sessionDirectory, input.draft.sessionID, () =>
      input.client.session.promptAsync({
        sessionID: input.draft.sessionID,
        agent: input.draft.agent,
        model: input.draft.model,
        messageID,
        parts: requestParts,
        variant: input.draft.variant,
      }),
    )
    setAccepted()
    console.debug("[prompt-submit]", {
      stage: "request-complete",
      sessionID: input.draft.sessionID,
      messageID,
    })
    performance.mark("submit:http-send:end")
    performance.measure("submit:http-send", "submit:http-send:start", "submit:http-send:end")
    performance.measure("submit:total", "submit:start", "submit:http-send:end")
    console.debug(`[perf:submit] breakdown ${submitMeasureSummary()}`)
    return true
  } catch (err) {
    if (await delivered(input.globalSync, input.draft.sessionDirectory, input.draft.sessionID, messageID)) {
      setAccepted()
      return true
    }
    setIdle()
    remove()
    throw err
  }
}

type PromptSubmitInput = {
  gptProBackground?: Accessor<boolean>
  info: Accessor<{ id: string; channel?: Session["channel"] } | undefined>
  imageAttachments: Accessor<ImageAttachmentPart[]>
  commentCount: Accessor<number>
  autoAccept: Accessor<boolean>
  mode: Accessor<"normal" | "shell">
  working: Accessor<boolean>
  editor: () => HTMLDivElement | undefined
  queueScroll: () => void
  promptLength: (prompt: Prompt) => number
  addToHistory: (prompt: Prompt, mode: "normal" | "shell") => void
  resetHistoryNavigation: () => void
  setMode: (mode: "normal" | "shell") => void
  setPopover: (popover: "at" | "slash" | null) => void
  resetInputUndo: (prompt?: Prompt, cursor?: number) => void
  newSessionWorktree?: Accessor<string | undefined>
  onNewSessionWorktreeReset?: () => void
  shouldQueue?: Accessor<boolean>
  onQueue?: (draft: FollowupDraft) => void
  onAbort?: () => void | Promise<void>
  transformPromptText?: (text: string) => string
  onUserMessageCreated?: (messageID: string) => void
  onSubmit?: (sessionID: string, options?: SubmitOptions) => void
  onSubmitFailed?: (sessionID: string) => void
  onSubmitted?: (options?: SubmitOptions) => void
}

export type SubmitOptions = {
  /**
   * Intervention (steer + flush): post the prompt immediately even while the
   * session is busy, then gracefully interrupt the in-flight step so the
   * server consumes it right away. The run continues with the new prompt and
   * callers blocked on it (e.g. a parent task tool) keep waiting.
   */
  intervene?: boolean
  /**
   * Keep the current viewport: submit without scrolling to the bottom or
   * following the streaming reply. The session page uses this to let the
   * user keep reading where they are while the prompt runs.
   */
  keepViewport?: boolean
}

export function createPromptSubmit(input: PromptSubmitInput) {
  const navigate = useNavigate()
  const sdk = useSDK()
  const sync = useSync()
  const globalSync = useGlobalSync()
  const local = useLocal()
  const server = useServer()
  const permission = usePermission()
  const prompt = usePrompt()
  const layout = useLayout()
  const sessionTabs = useSessionTabs()
  const language = useLanguage()
  const params = useParams()
  const marked = useMarked()

  const errorMessage = (err: unknown) => {
    if (err && typeof err === "object" && "data" in err) {
      const data = (err as { data?: { message?: string } }).data
      if (data?.message) return data.message
    }
    if (err instanceof Error) return err.message
    return language.t("common.requestFailed")
  }

  const abortOnce = async (overrideSessionID?: string) => {
    const sessionID = overrideSessionID ?? params.id
    if (!sessionID) return Promise.resolve()

    const t0 = performance.now()
    const dispatch = dispatching.get(sessionID)
    console.debug(`[abort] start sessionID=${sessionID} directory=${sdk.directory} t=${t0}`)

    const optimisticTarget = finalizeRunningAssistantLocally({ globalSync, directory: sdk.directory, sessionID })
    console.debug(
      `[abort] optimistic local state sessionID=${sessionID} msgCompleted=${optimisticTarget ?? "none"} dt=${performance.now() - t0}`,
    )

    try {
      await input.onAbort?.()
      console.debug(`[abort] pre-abort hook done sessionID=${sessionID} dt=${performance.now() - t0}`)
    } catch (error) {
      console.error(
        `[abort] pre-abort hook failed sessionID=${sessionID} err=${error instanceof Error ? error.message : String(error)}`,
      )
    }

    const queued = pending.get(sessionID)
    if (queued) {
      console.debug(`[abort] cancel local pending sessionID=${sessionID} directory=${sdk.directory}`)
      queued.abort.abort()
      queued.cleanup()
      pending.delete(sessionID)
    }
    // Order stop after the send acknowledgement, not against a second HTTP request.
    await dispatch?.catch(() => false)
    console.debug(
      `[abort] POST /session/:id/abort sessionID=${sessionID} directory=${sdk.directory} queued=${!!queued}`,
    )
    return sdk.client.session
      .abort({
        sessionID,
      })
      .then(() => {
        console.debug(`[abort] POST done sessionID=${sessionID} totalMs=${performance.now() - t0}`)
      })
      .catch((err) => {
        console.debug(`[abort] POST failed sessionID=${sessionID} err=${String(err)}`)
        showToast({ title: language.t("common.requestFailed"), description: errorMessage(err) })
      })
  }

  const abort = (overrideSessionID?: string) => {
    const sessionID = overrideSessionID ?? params.id
    if (!sessionID) return Promise.resolve()
    const existing = stopping.get(sessionID)
    if (existing) return existing
    const operation = abortOnce(sessionID).finally(() => {
      if (stopping.get(sessionID) === operation) stopping.delete(sessionID)
    })
    stopping.set(sessionID, operation)
    return operation
  }

  const removeContextItems = (items: { key: string }[], scope?: { dir: string; id?: string }) => {
    for (const item of items) {
      prompt.context.remove(item.key, scope)
    }
  }

  const clearContext = (scope?: { dir: string; id?: string }) => {
    for (const item of prompt.context.items(scope)) {
      prompt.context.remove(item.key, scope)
    }
  }

  const handleSubmit = async (event: Event, options?: SubmitOptions) => {
    event.preventDefault()
    if (params.id && globalSync.session.history.pending(sdk.directory, params.id)) {
      console.debug(`[session-history] sid=${params.id} stage=submit-blocked`)
      return
    }
    const submissionKey = pendingSessionKey(sdk.url, sdk.directory, params.draftID)
    if (!params.id && pendingSessionSubmissions.entries[submissionKey]) {
      console.debug(`[new-session-submit] duplicate ignored key=${submissionKey}`)
      return
    }
    const intervene = options?.intervene === true

    const attempt = crypto.randomUUID()
    const diagnose = (stage: string, details?: Record<string, unknown>) =>
      console.debug("[prompt-submit]", { attempt, stage, intervene, ...details })

    // Clear stale marks from previous submit
    performance.clearMarks("submit:start")
    performance.clearMarks("submit:session-create:start")
    performance.clearMarks("submit:session-create:end")
    performance.clearMarks("submit:navigate:start")
    performance.clearMarks("submit:navigate:end")
    performance.clearMarks("submit:clear-input:start")
    performance.clearMarks("submit:clear-input:end")
    performance.clearMarks("submit:first-raf")
    performance.clearMarks("submit:optimistic-add:start")
    performance.clearMarks("submit:optimistic-add:end")
    performance.clearMarks("submit:http-send:start")
    performance.clearMarks("submit:http-send:end")
    performance.clearMarks("submit:dom-mount")

    performance.mark("submit:start")

    const currentPrompt = prompt.current()
    const currentContext = prompt.context.items().slice()
    const submittedDraft = params.id
      ? undefined
      : layout.sessionBar.drafts().find((draft) => draft.id === params.draftID)
    const submittedScope = { dir: params.dir!, id: params.id ?? submittedDraft?.id }
    // When the active draft promotes into a session, the draft route stays
    // mounted (showing the typed prompt) until the router commits the session
    // route. Defer resetting the consumed prompt scope until that commit —
    // sessionTabs.promoteDraft fires it via onCommit.
    let deferScopeReset = false
    let pendingScopeReset: (() => void) | undefined
    const mode = input.mode()
    const editorText = promptText(currentPrompt)
    const text = mode === "normal" ? (input.transformPromptText?.(editorText) ?? editorText) : editorText
    const submittedPrompt: Prompt = [...currentPrompt]
    const gptProBackground = submittedPrompt.some((part) => part.type === "agent" && part.name === "gpt-pro")
      ? input.gptProBackground?.()
      : undefined
    if (text !== editorText) {
      const textIndex = submittedPrompt.findIndex((part) => part.type === "text")
      if (textIndex >= 0) {
        const part = submittedPrompt[textIndex]
        if (part?.type === "text") submittedPrompt[textIndex] = { ...part, content: text, start: 0, end: text.length }
      }
    }
    const images = input.imageAttachments().slice()

    diagnose("start", {
      sessionID: params.id,
      draftID: submittedDraft?.id,
      mode,
      textLength: text.length,
      images: images.length,
      comments: input.commentCount(),
      working: input.working(),
    })

    if (
      text.trim().length === 0 &&
      images.length === 0 &&
      input.commentCount() === 0 &&
      !(mode === "normal" && currentContext.some((item) => item.type === "session"))
    ) {
      diagnose("skip", { reason: "empty" })
      if (input.working()) abort()
      return
    }

    const activeChannel = input.info()?.channel ?? (!params.id ? local.channel.current() : undefined)
    if (activeChannel) {
      diagnose("channel-resolved", {
        advisor: activeChannel.advisor,
        model: activeChannel.model ?? "default",
        source: input.info()?.channel ? "session" : "draft",
      })
    }
    const hookControlCommand = mode === "normal" ? sessionHookControlCommand(text) : undefined
    if (
      mode === "normal" &&
      (currentContext.some((item) => item.type === "session") ||
        currentPrompt.some((part) => part.type === "session")) &&
      (hookControlCommand ||
        (!activeChannel &&
          text.startsWith("/") &&
          sync.data.command.some((item) => item.name === text.split(" ")[0].slice(1))))
    ) {
      showToast({ title: language.t("prompt.session.commandUnsupported") })
      return
    }
    if (hookControlCommand) {
      const sessionID = params.id
      if (!sessionID) {
        diagnose("skip", { reason: "hook-control-without-session" })
        showToast({
          title: language.t("toast.session.hooks.failed.title"),
          description: language.t("toast.session.hooks.failed.description"),
        })
        return
      }

      input.addToHistory(currentPrompt, mode)
      input.resetHistoryNavigation()
      prompt.reset()
      input.resetInputUndo()
      input.setPopover(null)

      const enabled = hookControlCommand === "resume"
      sdk.client.session
        .hookControl({
          sessionID,
          pluginHookControlInput: sessionHookControlInput(enabled),
        })
        .then(() => {
          showToast({
            title: enabled
              ? language.t("toast.session.hooks.enabled.title")
              : language.t("toast.session.hooks.disabled.title"),
            description: enabled
              ? language.t("toast.session.hooks.enabled.description")
              : language.t("toast.session.hooks.disabled.description"),
          })
        })
        .catch(() => {
          showToast({
            title: language.t("toast.session.hooks.failed.title"),
            description: language.t("toast.session.hooks.failed.description"),
          })
          prompt.set(currentPrompt, input.promptLength(currentPrompt))
          input.resetInputUndo(currentPrompt, input.promptLength(currentPrompt))
        })
      return
    }

    const openclaw = server.current?.integration === "openclaw"
    const genericagent = server.current?.integration === "genericagent"
    const currentModel =
      (activeChannel
        ? {
            id: activeChannel.model ?? "default",
            name: activeChannel.model ?? "default",
            provider: { id: `external-${activeChannel.advisor}`, name: activeChannel.advisor, models: {} },
          }
        : undefined) ??
      local.model.current() ??
      (openclaw
        ? {
            id: "claw",
            name: "Claw",
            provider: { id: "openclaw", name: "OpenClaw", models: {} },
          }
        : undefined)
    const currentAgent =
      (activeChannel ? { name: activeChannel.advisor } : undefined) ??
      local.agent.current() ??
      (openclaw ? { name: "claw" } : undefined)
    const variant = activeChannel ? undefined : local.model.variant.current()
    if (!currentModel || !currentAgent) {
      diagnose("skip", {
        reason: "missing-model-or-agent",
        hasModel: !!currentModel,
        hasAgent: !!currentAgent,
        hasChannel: !!activeChannel,
      })
      showToast({
        title: language.t("prompt.toast.modelAgentRequired.title"),
        description: language.t("prompt.toast.modelAgentRequired.description"),
      })
      return
    }

    input.addToHistory(currentPrompt, mode)
    input.resetHistoryNavigation()

    const currentDirectory = sdk.directory
    const rootDirectory = sync.project?.worktree || currentDirectory

    const isNewSession = !params.id
    const shouldAutoAccept = isNewSession && input.autoAccept()
    const worktreeSelection = input.newSessionWorktree?.() || "main"

    let sessionDirectory = currentDirectory
    let sessionCwd: string | undefined
    let client = sdk.client
    let createdSession = input.info()
    let worktreePrepared = false
    let prepared: FollowupSendInput["prepared"]
    let navigatedEarly = false
    let deferredRun: Promise<unknown> | undefined
    const firstMessageID = isNewSession && mode === "normal" ? Identifier.ascending("message") : undefined
    // Mint the session id up-front so the optimistic first message can render
    // directly in the real session timeline — no draft-route preview overlay.
    const firstSessionID = firstMessageID ? Identifier.descending("session") : undefined
    // "create" is the only worktree choice whose directory is unknown until the
    // async worktree.create resolves; everything else can enter the session
    // route immediately.
    const earlyDirectory = (() => {
      if (!firstSessionID) return undefined
      if (genericagent) return currentDirectory
      if (worktreeSelection === "create") return undefined
      return worktreeSelection === "main" ? rootDirectory : worktreeSelection
    })()
    if (earlyDirectory) {
      sessionDirectory = earlyDirectory
      if (genericagent && worktreeSelection !== "main" && worktreeSelection !== "create") {
        sessionCwd = worktreeSelection
      }
      client =
        sessionDirectory === currentDirectory
          ? sdk.client
          : sdk.createClient({ directory: sessionDirectory, throwOnError: true })
      if (sessionDirectory !== currentDirectory) globalSync.child(sessionDirectory)
      worktreePrepared = true
      input.onNewSessionWorktreeReset?.()
    }
    const preview = firstMessageID
      ? buildRequestParts({
          prompt: submittedPrompt,
          context: currentContext,
          images,
          text,
          sessionID: firstSessionID!,
          messageID: firstMessageID,
          sessionDirectory,
          gptProBackground,
        })
      : undefined
    const early = !!preview && !!firstMessageID && !!firstSessionID
    const resetEarly = () => {
      prompt.reset(submittedScope)
      removeContextItems(
        currentContext.filter((item) => item.type === "session" || !!item.comment?.trim()),
        submittedScope,
      )
      input.resetInputUndo()
      input.setMode("normal")
      input.setPopover(null)
    }
    if (early) {
      pendingSessionSubmissions.begin({
        key: submissionKey,
        directory: currentDirectory,
        draftID: submittedDraft?.id ?? params.draftID,
        message: {
          id: firstMessageID!,
          sessionID: firstSessionID!,
          role: "user",
          time: { created: Date.now() },
          agent: currentAgent.name,
          model: { providerID: currentModel.provider.id, modelID: currentModel.id, variant },
        },
        parts: preview.optimisticParts,
        sessionID: earlyDirectory ? firstSessionID : undefined,
        sessionDirectory: earlyDirectory ? sessionDirectory : undefined,
        phase: "preparing",
        retry: () => {
          void run(true)
        },
        edit: () => {
          const entry = pendingSessionSubmissions.entries[submissionKey]
          if (entry?.phase !== "failed") return
          if (entry.sessionID && !entry.created) {
            // The session never reached the server: drop the provisional
            // record and reopen the prompt on a fresh draft.
            pendingSessionSubmissions.finish(submissionKey)
            const dir = entry.sessionDirectory ?? currentDirectory
            sessionCreating.unmark(dir, entry.sessionID)
            sync.session.evict(entry.sessionID, dir)
            const draft = sessionTabs.createDraft(dir, "menu")
            const scope = { dir: base64Encode(dir), id: draft.id }
            for (const item of currentContext) prompt.context.add(item, scope)
            prompt.set(currentPrompt, input.promptLength(currentPrompt), scope)
            input.resetInputUndo(currentPrompt, input.promptLength(currentPrompt))
            input.setMode(mode)
            navigate(`/${base64Encode(dir)}/session/new/${draft.id}`)
            return
          }
          const scope = entry.sessionID
            ? { dir: base64Encode(entry.sessionDirectory!), id: entry.sessionID }
            : submittedScope
          pendingSessionSubmissions.finish(submissionKey)
          for (const item of currentContext) prompt.context.add(item, scope)
          prompt.set(currentPrompt, input.promptLength(currentPrompt), scope)
          input.resetInputUndo(currentPrompt, input.promptLength(currentPrompt))
          input.setMode(mode)
        },
      })
      resetEarly()
      if (earlyDirectory) {
        // Warm the markdown cache first: the timeline's first paint must be
        // the final render, not the instant raw-text fallback. During the
        // bounded wait the draft route shows the slim "preparing" banner, then
        // seed the message plus a provisional session record and enter the
        // session route. One renderer, one lifecycle, no handoff.
        const md = userMessageMarkdownInput({ parts: preview.optimisticParts, expanded: false })
        const warm = md
          ? prewarmMarkdown({
              marked,
              text: md.text,
              cacheKey: md.cacheKey,
              highlight: "defer",
              timeoutMs: 600,
            })
          : Promise.resolve(false)
        deferredRun = (async () => {
          await warm
          const now = Date.now()
          sessionCreating.mark(sessionDirectory, firstSessionID!)
          sync.session.created({
            directory: sessionDirectory,
            info: {
              id: firstSessionID!,
              slug: "",
              directory: sessionDirectory,
              projectID: sync.project?.id ?? "",
              title: text.slice(0, 60),
              version: "",
              time: { created: now, updated: now },
            },
          })
          if (sessionDirectory === currentDirectory) {
            globalSync.session.status.set(sessionDirectory, firstSessionID!, { type: "busy" })
            setSessionStatusPending(sessionDirectory, firstSessionID!, true, firstMessageID)
          }
          prepared = { ...preview, message: pendingSessionSubmissions.entries[submissionKey]!.message }
          sync.session.optimistic.add({
            directory: sessionDirectory,
            sessionID: firstSessionID!,
            message: prepared.message,
            parts: prepared.optimisticParts,
          })
          batch(() => {
            navigatedEarly = true
            pendingSessionSubmissions.send(submissionKey)
            if (!submittedDraft) {
              sessionTabs.ensureOpen({ directory: sessionDirectory, id: firstSessionID! })
              navigate(`/${base64Encode(sessionDirectory)}/session/${firstSessionID}`)
              return
            }
            const active = !params.id && params.draftID === submittedDraft.id
            if (active) {
              layout.handoff.setTabs(
                base64Encode(sessionDirectory),
                firstSessionID!,
                submittedDraft.id,
                base64Encode(currentDirectory),
              )
            }
            sessionTabs.promoteDraft(
              { directory: sessionDirectory, id: firstSessionID! },
              submittedDraft,
              active
                ? () => {
                    pendingScopeReset?.()
                    diagnose("draft-scope-reset", { sessionID: firstSessionID, draftID: submittedDraft.id })
                  }
                : undefined,
            )
            if (active) navigate(`/${base64Encode(sessionDirectory)}/session/${firstSessionID}`)
          })
          diagnose("preview-seeded", { sessionID: firstSessionID, messageID: firstMessageID })
        })()
      }
      diagnose("preview-ready", { messageID: firstMessageID })
    }

    const run = async (retry = false) => {
      if (retry && !pendingSessionSubmissions.retry(submissionKey)) return
      let session = createdSession
      let seeded = false
      try {
        if (isNewSession && !session && !worktreePrepared) {
          if (genericagent) {
            if (worktreeSelection !== "main" && worktreeSelection !== "create") {
              sessionCwd = worktreeSelection
            }
            sessionDirectory = currentDirectory
            client = sdk.client
          } else {
            if (worktreeSelection === "main") {
              sessionDirectory = rootDirectory
            }

            if (worktreeSelection === "create") {
              const rootClient =
                rootDirectory === currentDirectory
                  ? sdk.client
                  : sdk.createClient({
                      directory: rootDirectory,
                      throwOnError: true,
                    })
              const createdWorktree = await rootClient.worktree
                .create({ directory: rootDirectory })
                .then((x) => x.data)
                .catch((err) => {
                  showToast({
                    title: language.t("prompt.toast.worktreeCreateFailed.title"),
                    description: errorMessage(err),
                  })
                  return undefined
                })

              if (!createdWorktree?.directory) {
                diagnose("skip", { reason: "worktree-create-failed" })
                if (early) throw new Error(language.t("prompt.toast.worktreeCreateFailed.title"))
                showToast({
                  title: language.t("prompt.toast.worktreeCreateFailed.title"),
                  description: language.t("common.requestFailed"),
                })
                return
              }
              WorktreeState.pending(createdWorktree.directory)
              sessionDirectory = createdWorktree.directory
            }

            if (worktreeSelection !== "main" && worktreeSelection !== "create") {
              sessionDirectory = worktreeSelection
            }

            if (sessionDirectory !== currentDirectory) {
              // Guard: 确保 sessionDirectory 不为空（worktree 场景）
              if (!sessionDirectory || sessionDirectory.trim() === "") {
                diagnose("skip", { reason: "empty-worktree-directory" })
                if (early) throw new Error(language.t("prompt.toast.sessionCreateFailed.title"))
                console.error(
                  `[BUG] sessionDirectory is empty in worktree path sessionDirectory=${sessionDirectory || ""} currentDirectory=${currentDirectory} rootDirectory=${rootDirectory} worktreeSelection=${worktreeSelection}`,
                )
                showToast({
                  variant: "error",
                  title: language.t("prompt.toast.sessionCreateFailed.title"),
                  description: "工作树目录配置错误，请重试",
                })
                return
              }
              client = sdk.createClient({
                directory: sessionDirectory,
                throwOnError: true,
              })
              globalSync.child(sessionDirectory)
            } else {
              client = sdk.client
            }
          }

          input.onNewSessionWorktreeReset?.()
          worktreePrepared = true
        }

        if (!session && isNewSession) {
          performance.mark("submit:session-create:start")
          diagnose("session-create-start", { directory: sessionDirectory })
          const createSession = client.session.create.bind(client.session) as (
            parameters?: undefined,
            options?: {
              body?: {
                id?: string
                cwd?: string
                title?: string
                channel?: { kind: "acp"; advisor: string; model?: string; mode?: string; acpSessionID?: string }
              }
            },
          ) => Promise<{ data?: Session }>
          const channel = local.channel.current()
          const createBody = {
            ...(early && firstSessionID ? { id: firstSessionID } : {}),
            ...(genericagent && sessionCwd ? { cwd: sessionCwd } : {}),
            ...(channel
              ? {
                  channel: {
                    kind: "acp" as const,
                    advisor: channel.advisor,
                    ...(channel.model ? { model: channel.model } : {}),
                    ...(channel.mode ? { mode: channel.mode } : {}),
                  },
                }
              : {}),
          }
          const created = await createSession(
            undefined,
            Object.keys(createBody).length ? ({ body: createBody } as Parameters<typeof createSession>[1]) : undefined,
          )
            .then((x) => x.data ?? undefined)
            .catch((err) => {
              if (early) throw err
              showToast({
                title: language.t("prompt.toast.sessionCreateFailed.title"),
                description: errorMessage(err),
              })
              return undefined
            })
          performance.mark("submit:session-create:end")
          performance.measure("submit:session-create", "submit:session-create:start", "submit:session-create:end")
          diagnose("session-create-end", { sessionID: created?.id, directory: sessionDirectory })
          if (created) {
            sessionCreating.unmark(sessionDirectory, created.id)
            sync.session.created({ directory: sessionDirectory, info: created })
            session = created
            createdSession = created
            if (shouldAutoAccept) permission.enableAutoAccept(session.id, sessionDirectory)
            local.session.promote(sessionDirectory, session.id)
            const sessionID = session.id
            if (
              early &&
              mode === "normal" &&
              !prepared &&
              (activeChannel || !sync.data.command.some((cmd) => text.split(" ")[0] === `/${cmd.name}`))
            ) {
              const entry = pendingSessionSubmissions.entries[submissionKey]!
              prepared = {
                ...buildRequestParts({
                  prompt: submittedPrompt,
                  context: currentContext,
                  images,
                  text,
                  sessionID,
                  messageID: firstMessageID!,
                  sessionDirectory,
                  gptProBackground,
                }),
                message: { ...entry.message, sessionID },
              }
              sync.session.optimistic.add({
                directory: sessionDirectory,
                sessionID,
                message: prepared.message,
                parts: prepared.optimisticParts,
              })
              seeded = true
              diagnose("preview-seeded", { sessionID, messageID: firstMessageID })
            }
            if (early) pendingSessionSubmissions.promote(submissionKey, sessionDirectory, sessionID)

            // Apply project-task selection while the draft route is still mounted.
            // Pending is keyed by the UI directory (sdk.directory), which may differ from
            // sessionDirectory when creating a worktree session.
            const pendingMount =
              takePendingProjectTaskMount(currentDirectory) ??
              (sessionDirectory !== currentDirectory ? takePendingProjectTaskMount(sessionDirectory) : undefined)
            if (pendingMount?.taskID) {
              const taskID = pendingMount.taskID
              const inject = pendingMount.inject
              console.log(
                `[submit] apply pending project-task mount session=${session.id} task=${taskID} inject=${inject} uiDir=${currentDirectory} sessionDir=${sessionDirectory}`,
              )
              await client.projectTask
                .mount({
                  sessionID: session.id,
                  projectTaskMountInput: { taskID },
                })
                .catch((err: unknown) => {
                  const msg = err instanceof Error ? err.message : String(err)
                  console.warn(`[submit] pending project-task mount failed session=${session!.id} err=${msg}`)
                  showToast({
                    variant: "error",
                    title: language.t("common.requestFailed"),
                    description: msg,
                  })
                })
              // mount enables inject by default; honor explicit opt-out from the new-session UI
              if (!inject) {
                await client.session
                  .update({
                    sessionID: session.id,
                    injectTaskContext: false,
                  })
                  .catch((err: unknown) => {
                    const msg = err instanceof Error ? err.message : String(err)
                    console.warn(`[submit] pending inject=false failed session=${session!.id} err=${msg}`)
                  })
              }
            }

            console.debug(
              `[session-bar] draft transition start directory=${currentDirectory} sessionDirectory=${sessionDirectory} sessionID=${sessionID} earlyNav=${String(navigatedEarly)}`,
            )
            performance.mark("submit:navigate:start")
            if (!navigatedEarly)
              batch(() => {
                // draftDir lets the tab bar and draft route mask the consumed draft
                // for the rest of the router transition (params.id stays stale until
                // the new route commits).
                if (!submittedDraft) {
                  console.error(
                    `[session-bar] draft transition missing draft routeDraftID=${params.draftID ?? "none"} sessionID=${sessionID}`,
                  )
                  sessionTabs.ensureOpen({ directory: sessionDirectory, id: sessionID })
                  navigate(`/${base64Encode(sessionDirectory)}/session/${sessionID}`)
                  return
                }
                const active = !params.id && params.draftID === submittedDraft.id
                if (active && !early) deferScopeReset = true
                console.debug(
                  `[session-bar] draft promotion decision draftID=${submittedDraft.id} sessionID=${sessionID} active=${active}`,
                )
                if (active) {
                  layout.handoff.setTabs(
                    base64Encode(sessionDirectory),
                    sessionID,
                    submittedDraft.id,
                    base64Encode(currentDirectory),
                  )
                }
                sessionTabs.promoteDraft(
                  { directory: sessionDirectory, id: sessionID },
                  submittedDraft,
                  active
                    ? () => {
                        pendingScopeReset?.()
                        diagnose("draft-scope-reset", { sessionID, draftID: submittedDraft.id })
                      }
                    : undefined,
                )
                if (active) navigate(`/${base64Encode(sessionDirectory)}/session/${sessionID}`)
              })
            performance.mark("submit:navigate:end")
            performance.measure("submit:navigate", "submit:navigate:start", "submit:navigate:end")
            console.debug(
              `[session-bar] draft transition committed directory=${currentDirectory} sessionDirectory=${sessionDirectory} sessionID=${sessionID}`,
            )
          }
        }
        if (!session) {
          diagnose("skip", { reason: "missing-session" })
          if (early) throw new Error(language.t("prompt.toast.sessionCreateFailed.title"))
          showToast({
            title: language.t("prompt.toast.promptSendFailed.title"),
            description: language.t("prompt.toast.promptSendFailed.description"),
          })
          return
        }

        const send = (session: { id: string }) => {
          const isCurrentSubmission = () =>
            (params.id === session.id && sdk.directory === sessionDirectory) ||
            (!params.id && params.draftID === submittedDraft?.id && sdk.directory === currentDirectory)
          const model = {
            modelID: currentModel.id,
            providerID: currentModel.provider.id,
          }
          const agent = currentAgent.name
          const context = currentContext
          const consumedContext = context.filter((item) => item.type === "session" || !!item.comment?.trim())
          const draft: FollowupDraft = {
            sessionID: session.id,
            sessionDirectory,
            prompt: submittedPrompt,
            context,
            agent,
            model,
            variant,
            gptProBackground,
            ...(activeChannel ? { channel: { advisor: activeChannel.advisor } } : {}),
          }

          const scopeResetAction = () => {
            prompt.reset(submittedScope)
            removeContextItems(consumedContext, submittedScope)
          }

          const clearInput = () => {
            if (early) return
            if (deferScopeReset) pendingScopeReset = scopeResetAction
            else prompt.reset(submittedScope)
            input.resetInputUndo()
            input.setMode("normal")
            input.setPopover(null)
          }

          const restoreInput = () => {
            if (early && pendingSessionSubmissions.entries[submissionKey]) {
              pendingSessionSubmissions.fail(submissionKey, language.t("prompt.toast.promptSendFailed.description"))
              return
            }
            const scope = early ? { dir: base64Encode(sessionDirectory), id: session.id } : submittedScope
            for (const item of consumedContext) prompt.context.add(item, scope)
            prompt.set(currentPrompt, input.promptLength(currentPrompt), scope)
            input.resetInputUndo(currentPrompt, input.promptLength(currentPrompt))
            input.setMode(mode)
            input.setPopover(null)
            requestAnimationFrame(() => {
              const editor = input.editor()
              if (!mayFocusComposer(editor)) {
                console.debug("[prompt-isolation] failed-send focus skipped foreign composer")
                return
              }
              if (!editor) return
              editor.focus()
              setCursorPosition(editor, input.promptLength(currentPrompt))
              input.queueScroll()
            })
          }

          if (!isNewSession && mode === "normal" && !intervene && input.shouldQueue?.()) {
            diagnose("queued", { sessionID: session.id, directory: sessionDirectory })
            input.onQueue?.(draft)
            clearContext(submittedScope)
            clearInput()
            return
          }

          if (!early || isCurrentSubmission()) input.onSubmit?.(session.id, options)

          if (mode === "shell") {
            clearInput()
            client.session
              .shell({
                sessionID: session.id,
                agent,
                model,
                command: text,
              })
              .catch((err) => {
                input.onSubmitFailed?.(session.id)
                showToast({
                  title: language.t("prompt.toast.shellSendFailed.title"),
                  description: errorMessage(err),
                })
                restoreInput()
              })
            // session.shell resolves only when the turn ends; release the
            // pending entry once the request is dispatched so the composer
            // stays usable for the whole run.
            if (early) pendingSessionSubmissions.finish(submissionKey)
            return
          }

          if (text.startsWith("/") && !activeChannel) {
            const [cmdName, ...args] = text.split(" ")
            const commandName = cmdName.slice(1)
            const customCommand = sync.data.command.find((c) => c.name === commandName)
            if (customCommand) {
              const messageID = firstMessageID ?? Identifier.ascending("message")
              if (!early) input.onUserMessageCreated?.(messageID)
              addOptimisticCommandMessage({
                sync,
                directory: sessionDirectory,
                sessionID: session.id,
                messageID,
                command: commandName,
                arguments: args.join(" "),
                source: customCommand.source,
                agent,
                model,
                variant,
              })
              clearInput()
              globalSync.session.history
                .send(sessionDirectory, session.id, () =>
                  client.session.command({
                    sessionID: session.id,
                    messageID,
                    command: commandName,
                    arguments: args.join(" "),
                    agent,
                    model: `${model.providerID}/${model.modelID}`,
                    variant,
                    parts: images.map((attachment) => ({
                      id: Identifier.ascending("part"),
                      type: "file" as const,
                      mime: attachment.mime,
                      url: attachment.dataUrl,
                      filename: attachment.filename,
                    })),
                  }),
                )
                .then(() => {
                  completeOptimisticCommandMessage({
                    sync,
                    directory: sessionDirectory,
                    sessionID: session.id,
                    messageID,
                  })
                })
                .catch(async (err) => {
                  if (await delivered(globalSync, sessionDirectory, session.id, messageID)) {
                    completeOptimisticCommandMessage({
                      sync,
                      directory: sessionDirectory,
                      sessionID: session.id,
                      messageID,
                    })
                    return
                  }
                  input.onSubmitFailed?.(session.id)
                  removeOptimisticCommandMessage({
                    sync,
                    directory: sessionDirectory,
                    sessionID: session.id,
                    messageID,
                  })
                  showToast({
                    title: language.t("prompt.toast.commandSendFailed.title"),
                    description: formatServerError(err, language.t, language.t("common.requestFailed")),
                  })
                  restoreInput()
                })
              // session.command resolves only when the turn ends; release the
              // pending entry once the request is dispatched so the composer
              // stays usable for the whole run.
              if (early) pendingSessionSubmissions.finish(submissionKey)
              return
            }
          }

          const messageID = firstMessageID ?? Identifier.ascending("message")
          if (!early) input.onUserMessageCreated?.(messageID)

          const removeOptimisticMessage = () => {
            sync.session.optimistic.remove({
              directory: sessionDirectory,
              sessionID: session.id,
              messageID,
            })
          }

          // For a deferred draft-promotion reset, comment chips stay visible on the
          // draft composer until the route commits (scopeResetAction clears them).
          if (!deferScopeReset && !early) removeContextItems(consumedContext, submittedScope)
          performance.mark("submit:clear-input:start")
          clearInput()
          performance.mark("submit:clear-input:end")
          performance.measure("submit:clear-input", "submit:clear-input:start", "submit:clear-input:end")
          performance.measure("submit:sync-path", "submit:start", "submit:clear-input:end")

          requestAnimationFrame(() => {
            performance.mark("submit:first-raf")
            performance.measure("submit:to-first-raf", "submit:start", "submit:first-raf")
            console.debug(`[perf:submit] first-raf breakdown ${submitMeasureSummary()}`)
            if (!early || isCurrentSubmission()) input.onSubmitted?.(options)
          })

          const waitForWorktree = async () => {
            const stop = stopping.get(session.id)
            if (stop) await stop
            const worktree = WorktreeState.get(sessionDirectory)
            if (!worktree || worktree.status !== "pending") {
              diagnose("worktree-ready", { directory: sessionDirectory, status: worktree?.status ?? "untracked" })
              return true
            }

            diagnose("worktree-wait", { directory: sessionDirectory })

            if (sessionDirectory === currentDirectory) {
              setSessionStatusPending(sessionDirectory, session.id, true, messageID)
              globalSync.session.status.set(sessionDirectory, session.id, { type: "busy" })
            }

            const controller = new AbortController()
            const cleanup = () => {
              if (sessionDirectory === currentDirectory) {
                setSessionStatusPending(sessionDirectory, session.id, false, messageID)
                globalSync.session.status.set(sessionDirectory, session.id, { type: "idle" })
              }
              removeOptimisticMessage()
              restoreInput()
            }

            pending.set(session.id, { abort: controller, cleanup })

            const abortWait = new Promise<Awaited<ReturnType<typeof WorktreeState.wait>>>((resolve) => {
              if (controller.signal.aborted) {
                resolve({ status: "failed", message: "aborted" })
                return
              }
              controller.signal.addEventListener(
                "abort",
                () => {
                  resolve({ status: "failed", message: "aborted" })
                },
                { once: true },
              )
            })

            const timeoutMs = 5 * 60 * 1000
            const timer = { id: undefined as number | undefined }
            const timeout = new Promise<Awaited<ReturnType<typeof WorktreeState.wait>>>((resolve) => {
              timer.id = window.setTimeout(() => {
                resolve({
                  status: "failed",
                  message: language.t("workspace.error.stillPreparing"),
                })
              }, timeoutMs)
            })

            const result = await Promise.race([WorktreeState.wait(sessionDirectory), abortWait, timeout]).finally(
              () => {
                if (timer.id === undefined) return
                clearTimeout(timer.id)
              },
            )
            pending.delete(session.id)
            diagnose("worktree-wait-finished", {
              directory: sessionDirectory,
              status: result.status,
              aborted: controller.signal.aborted,
            })
            if (controller.signal.aborted) return false
            if (result.status === "failed") throw new Error(result.message)
            return true
          }

          diagnose("dispatch", { sessionID: session.id, directory: sessionDirectory })
          if (retry && prepared && !seeded) {
            sync.session.optimistic.add({
              directory: sessionDirectory,
              sessionID: session.id,
              message: prepared.message,
              parts: prepared.optimisticParts,
            })
            pendingSessionSubmissions.promote(submissionKey, sessionDirectory, session.id)
          }
          const dispatch = sendFollowupDraft({
            client,
            sync,
            globalSync,
            draft,
            messageID,
            optimisticBusy: sessionDirectory === currentDirectory,
            before: waitForWorktree,
            prepared,
          })
          dispatching.set(session.id, dispatch)
          void dispatch
            .finally(() => {
              if (dispatching.get(session.id) === dispatch) dispatching.delete(session.id)
            })
            .then((sent) => {
              if (!sent) {
                input.onSubmitFailed?.(session.id)
                return
              }
              if (early) pendingSessionSubmissions.finish(submissionKey)
              if (intervene && !stopping.has(session.id)) {
                // Mirror flushQueued(): finalize the running assistant locally so the
                // timeline does not show the interrupted turn as active until events
                // land, then ask the server to gracefully interrupt the in-flight
                // step and serve the posted prompt immediately.
                finalizeRunningAssistantLocally({ globalSync, directory: sdk.directory, sessionID: session.id })
                console.debug(`[intervene] flushing session=${session.id}`)
                void sdk.client.session
                  .flush({ sessionID: session.id })
                  .then(() => {
                    console.debug(`[intervene] flush done session=${session.id}`)
                  })
                  .catch((err) => {
                    console.warn(
                      `[intervene] flush failed session=${session.id} err=${err instanceof Error ? err.message : String(err)}`,
                    )
                  })
              }
            })
            .catch((err) => {
              input.onSubmitFailed?.(session.id)
              if (aborted(err)) return
              pending.delete(session.id)
              if (sessionDirectory === currentDirectory) {
                setSessionStatusPending(sessionDirectory, session.id, false, messageID)
                globalSync.session.status.set(sessionDirectory, session.id, { type: "idle" })
              }
              showToast({
                title: language.t("prompt.toast.promptSendFailed.title"),
                description: errorMessage(err),
              })
              removeOptimisticMessage()
              restoreInput()
            })
        }
        return send(session)
      } catch (err) {
        if (!early) throw err
        if (firstSessionID) sessionCreating.unmark(sessionDirectory, firstSessionID)
        if (navigatedEarly && sessionDirectory === currentDirectory) {
          setSessionStatusPending(sessionDirectory, firstSessionID, false, firstMessageID)
          globalSync.session.status.set(sessionDirectory, firstSessionID, { type: "idle" })
        }
        pendingSessionSubmissions.fail(submissionKey, errorMessage(err))
      }
    }
    // The early seed path defers `run` until the provisional session and
    // optimistic message are committed; `run` is only referenced lazily so the
    // declaration order does not matter.
    if (deferredRun) {
      return deferredRun.then(
        () => run(),
        (err) => {
          pendingSessionSubmissions.fail(submissionKey, errorMessage(err))
          throw err
        },
      )
    }
    return run()
  }

  const handlePrimaryAction = (event: Event, action: "send" | "stop") => {
    event.preventDefault()
    const stop = action === "stop" || input.working()
    console.debug(`[prompt-isolation] primary action=${stop ? "stop" : "send"} session=${params.id ?? "none"}`)
    return stop ? abort() : handleSubmit(event)
  }

  return {
    abort,
    handleSubmit,
    handlePrimaryAction,
  }
}
