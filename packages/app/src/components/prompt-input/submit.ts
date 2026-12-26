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
import {
  captureAttachments,
  carriedAttachments,
  imageRequestParts,
  imagesOf,
  type ConsumePhase,
  type SendRoute,
} from "./composer-attachments"
import { useComposerAttachments } from "./use-composer-attachments"
import { promptText } from "./prompt-text"
import { setCursorPosition } from "./editor-dom"
import { mayFocusComposer } from "./composer-boundary"
import { formatServerError } from "@/utils/server-errors"
import { sessionHookControlCommand, sessionHookControlInput } from "@/pages/session/session-hook-controls"
import { pendingProjectTaskMount, setPendingProjectTaskMount, takePendingProjectTaskMount } from "@/components/session/pending-project-task-mount"
import { setSessionStatusPending } from "@/context/global-sync/session-status-refresh"
import { pendingSessionKey, pendingSessionSubmissions } from "./pending-session"
import { handoffCreatedSession } from "@/context/session-draft-handoff"
import { LocalBackendUnavailableError } from "@/services/transport"

type PendingPrompt = {
  abort: AbortController
  cleanup: VoidFunction
}

const ABORT_COALESCE_WINDOW_MS = 1_000
const ABORT_REQUEST_TIMEOUT_MS = 15_000

export type AbortMode = "full" | "pause"
export type AbortOptions = {
  mode?: AbortMode
}

type StoppingAttempt = {
  mode: AbortMode
  startedAt: number
  controller: AbortController
  promise: Promise<void>
  superseded: boolean
}

const pending = new Map<string, PendingPrompt>()
const dispatching = new Map<string, Promise<boolean>>()
const stopping = new Map<string, StoppingAttempt>()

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
    const page = await globalSync.session.messages.page({ directory, sessionID, limit: 20 }).catch((error) => {
      console.debug(`[prompt-submit] delivery lookup failed session=${sessionID} message=${messageID} error=${String(error)}`)
    })
    if (page && found(page.session)) {
      console.info(`[prompt-submit] delivery confirmed session=${sessionID} message=${messageID}`)
      return true
    }
  }
  console.info(`[prompt-submit] delivery unconfirmed session=${sessionID} message=${messageID}`)
  return false
}

const draftText = (prompt: Prompt) => promptText(prompt)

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
  const images = imagesOf(input.draft.prompt)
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

  const setAccepted = (error?: unknown) => {
    if (!input.optimisticBusy) return
    setSessionStatusPending(input.draft.sessionDirectory, input.draft.sessionID, false, pendingToken)
    if (error instanceof LocalBackendUnavailableError) {
      // The reconnect snapshot may have kept our optimistic busy status while
      // the delivery check still owned its pending token.
      void input.globalSync.session.status.refresh(input.draft.sessionDirectory, "server-connected")
    }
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
          parts: imageRequestParts(images),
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
        setAccepted(err)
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
      setAccepted(err)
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
  onQueue?: (draft: FollowupDraft, options?: { paused?: boolean }) => void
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
  const attachments = useComposerAttachments()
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

  const abortOnce = async (
    sessionID: string,
    options: AbortOptions | undefined,
    attempt: { controller: AbortController; superseded: boolean },
  ) => {
    const mode: AbortMode = options?.mode ?? "full"
    const t0 = performance.now()
    const dispatch = dispatching.get(sessionID)
    console.debug(`[abort] start sessionID=${sessionID} directory=${sdk.directory} mode=${mode} t=${t0}`)

    // Run pre-abort hooks FIRST (e.g. pause client followup queue, stop external
    // math workers) before backend status can transition to idle.
    try {
      await input.onAbort?.()
      console.debug(`[abort] pre-abort hook done sessionID=${sessionID} mode=${mode} dt=${performance.now() - t0}`)
    } catch (error) {
      console.error(
        `[abort] pre-abort hook failed sessionID=${sessionID} mode=${mode} err=${error instanceof Error ? error.message : String(error)}`,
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
    if (attempt.superseded) {
      console.debug(`[abort] skipped superseded attempt before POST sessionID=${sessionID} mode=${mode}`)
      return
    }
    console.debug(
      `[abort] POST /session/:id/abort sessionID=${sessionID} directory=${sdk.directory} mode=${mode} queued=${!!queued}`,
    )
    const timeout = setTimeout(() => {
      attempt.controller.abort(new Error("Abort request timed out"))
    }, ABORT_REQUEST_TIMEOUT_MS)
    try {
      await sdk.client.session.abort(
        {
          sessionID,
          ...(options?.mode ? { mode: options.mode } : {}),
        },
        { signal: attempt.controller.signal },
      )
      console.debug(`[abort] POST done sessionID=${sessionID} mode=${mode} totalMs=${performance.now() - t0}`)
    } catch (err) {
      if (attempt.superseded) {
        console.debug(`[abort] superseded request settled sessionID=${sessionID} mode=${mode}`)
        return
      }
      console.debug(`[abort] POST failed sessionID=${sessionID} mode=${mode} err=${String(err)}`)
      showToast({ title: language.t("common.requestFailed"), description: errorMessage(err) })
    } finally {
      clearTimeout(timeout)
    }
  }

  const abort = (overrideSessionID?: string, options?: AbortOptions) => {
    const sessionID = overrideSessionID ?? params.id
    if (!sessionID) return Promise.resolve()
    const mode: AbortMode = options?.mode ?? "full"
    const now = Date.now()
    const existing = stopping.get(sessionID)
    if (existing) {
      const escalates = existing.mode === "pause" && mode === "full"
      const elapsed = now - existing.startedAt
      if (!escalates && existing.mode === mode && elapsed < ABORT_COALESCE_WINDOW_MS) {
        console.debug(`[abort] coalesced sessionID=${sessionID} mode=${mode} elapsedMs=${elapsed}`)
        return existing.promise
      }
      console.debug(
        `[abort] superseding in-flight abort sessionID=${sessionID} prevMode=${existing.mode} nextMode=${mode} elapsedMs=${elapsed} escalates=${escalates}`,
      )
      existing.superseded = true
      existing.controller.abort()
    }
    const controller = new AbortController()
    const attempt: StoppingAttempt = {
      mode,
      startedAt: now,
      controller,
      superseded: false,
      promise: Promise.resolve(),
    }
    const operation = abortOnce(sessionID, options, attempt).finally(() => {
      if (stopping.get(sessionID) === attempt) stopping.delete(sessionID)
    })
    attempt.promise = operation
    stopping.set(sessionID, attempt)
    return operation
  }

  const submit = async (event: Event, options?: SubmitOptions) => {
    event.preventDefault()
    if (params.id && globalSync.session.history.pending(sdk.directory, params.id)) {
      console.debug(`[session-history] sid=${params.id} stage=submit-blocked`)
      return
    }
    const submissionServer = sdk.url
    const submissionKey = pendingSessionKey(submissionServer, sdk.directory, params.draftID)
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
    const currentContext = attachments.context().slice()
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
    const captured = captureAttachments({ prompt: currentPrompt, context: currentContext, images })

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
    if (
      activeChannel?.kind === "cli" &&
      (mode !== "normal" || currentContext.length || currentPrompt.some((p) => p.type !== "text") || images.length || input.commentCount())
    ) {
      showToast({ title: language.t("sessionGraph.cliTextOnly") })
      return
    }
    // Early navigation can clear the draft scope before the create request runs.
    const createChannel = activeChannel && {
      kind: activeChannel.kind ?? ("acp" as const),
      advisor: activeChannel.advisor,
      ...(activeChannel.profileID ? { profileID: activeChannel.profileID } : {}),
      ...(activeChannel.model ? { model: activeChannel.model } : {}),
      ...(activeChannel.mode && (activeChannel.kind !== "cli" || activeChannel.mode !== "restricted")
        ? { mode: activeChannel.mode }
        : {}),
    }
    if (activeChannel) {
      diagnose("channel-resolved", {
        advisor: activeChannel.advisor,
        model: activeChannel.model ?? "default",
        source: input.info()?.channel ? "session" : "draft",
      })
    }
    const commandName = text.split(" ")[0].slice(1)
    const customCommand =
      mode === "normal" && !activeChannel && text.startsWith("/")
        ? sync.data.command.find((item) => item.name === commandName)
        : undefined
    // Computed once: the consume rule and the send branch below always agree.
    const route: SendRoute = mode === "shell" ? "shell" : customCommand ? "command" : "prompt"
    const hookControlCommand = mode === "normal" ? sessionHookControlCommand(text) : undefined
    if (
      mode === "normal" &&
      (currentContext.some((item) => item.type === "session") ||
        currentPrompt.some((part) => part.type === "session")) &&
      (hookControlCommand || route === "command")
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
    const submittedDraftID = params.draftID
    const pendingMount = isNewSession
      ? mode === "normal"
        ? takePendingProjectTaskMount(currentDirectory)
        : pendingProjectTaskMount(currentDirectory)
      : undefined
    const localSelection = isNewSession ? local.session.snapshot() : undefined
    const shouldAutoAccept = isNewSession && input.autoAccept()
    const worktreeSelection = input.newSessionWorktree?.() || "main"

    let sessionDirectory = currentDirectory
    let client = sdk.client
    let createdSession = input.info()
    let prepared: FollowupSendInput["prepared"]
    let navigatedEarly = false
    // Resolves once the optimistic first message is in the timeline (false: abandoned).
    let seed: Promise<boolean> | undefined
    const firstMessageID = isNewSession && mode === "normal" ? Identifier.ascending("message") : undefined
    // Mint the session id up-front so the optimistic first message can render
    // directly in the real session timeline — no draft-route preview overlay.
    const firstSessionID = firstMessageID ? Identifier.descending("session") : undefined
    // "create" is the only worktree choice whose directory is unknown until the
    // async worktree.create resolves; everything else can enter the session
    // route immediately.
    const creation = {
      channel: createChannel,
      projectTask: pendingMount?.taskID ? { taskID: pendingMount.taskID, inject: pendingMount.inject } : undefined,
      target: genericagent
        ? {
            directory: currentDirectory,
            cwd: worktreeSelection !== "main" && worktreeSelection !== "create" ? worktreeSelection : undefined,
          }
        : worktreeSelection === "create"
          ? { newWorktreeAt: rootDirectory }
          : { directory: worktreeSelection === "main" ? rootDirectory : worktreeSelection },
    }
    const earlyDirectory = firstSessionID ? creation.target.directory : undefined
    const targetClient = (directory: string) =>
      directory === currentDirectory ? sdk.client : sdk.createClient({ directory, throwOnError: true })
    if (earlyDirectory) {
      sessionDirectory = earlyDirectory
      client = targetClient(sessionDirectory)
      if (sessionDirectory !== currentDirectory) globalSync.child(sessionDirectory)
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
    const ownsDraft = () => !params.id && params.draftID === submittedDraftID && sdk.directory === currentDirectory
    const promoteDraft = (sessionID: string) => {
      const active = ownsDraft()
      if (active && submittedDraft && !early) deferScopeReset = true
      handoffCreatedSession({
        tab: { directory: sessionDirectory, id: sessionID },
        draft: submittedDraft,
        active,
        tabs: sessionTabs,
        navigate,
        onCommit: () => {
          pendingScopeReset?.()
          diagnose("draft-scope-reset", { sessionID, draftID: submittedDraftID })
        },
      })
    }
    const resetEarly = () => {
      diagnose("attachments-consumed", { phase: "early", route })
      attachments.consume(captured, route, submittedScope, "early")
      input.resetInputUndo()
      input.setMode("normal")
      input.setPopover(null)
    }
    if (early) {
      pendingSessionSubmissions.begin({
        key: submissionKey,
        directory: currentDirectory,
        draftID: submittedDraft?.id ?? params.draftID,
        creation,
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
        phase: earlyDirectory ? "creating" : "creating-worktree",
        retry: () => {
          void run(true)
        },
        edit: () => {
          const entry = pendingSessionSubmissions.entries[submissionKey]
          if (entry?.phase !== "failed" || sdk.url !== submissionServer) return
          if (entry.sessionID && !entry.created) {
            // The session never reached the server: drop the optimistic
            // message (and its tab, if it was entered) and reopen the prompt
            // on a fresh draft.
            const dir = entry.sessionDirectory ?? currentDirectory
            const tab = { directory: dir, id: entry.sessionID }
            console.debug(`[new-session-submit] edit uncreated key=${submissionKey} session=${tab.id} seeded=${String(navigatedEarly)}`)
            batch(() => {
              pendingSessionSubmissions.finish(submissionKey)
              sync.session.optimistic.remove({ directory: dir, sessionID: tab.id, messageID: entry.message.id })
              if (navigatedEarly) void sessionTabs.remove(tab, "deleted", { navigate: false })
            })
            const draft = sessionTabs.createDraft(dir, "menu")
            if (localSelection) local.session.recoverDraft(dir, draft.id, localSelection, tab)
            if (entry.creation.projectTask && !pendingProjectTaskMount(dir).taskID) {
              setPendingProjectTaskMount(dir, entry.creation.projectTask)
            }
            const scope = { dir: base64Encode(dir), id: draft.id }
            attachments.restore(captured, { scope, cursor: input.promptLength(currentPrompt), reason: "pending-edit" })
            input.resetInputUndo(currentPrompt, input.promptLength(currentPrompt))
            input.setMode(mode)
            navigate(`/${base64Encode(dir)}/session/new/${draft.id}`)
            return
          }
          const createdDir = entry.resolvedTarget?.directory
          const worktreeRoot =
            "newWorktreeAt" in entry.creation.target ? entry.creation.target.newWorktreeAt : undefined
          if (!entry.created && createdDir && worktreeRoot) {
            console.debug(
              `[new-session-submit] edit: removing orphan worktree key=${submissionKey} directory=${createdDir}`,
            )
            WorktreeState.failed(createdDir, "session creation abandoned")
            void targetClient(worktreeRoot)
              .worktree.remove({ directory: worktreeRoot, worktreeRemoveInput: { directory: createdDir } })
              .then(() => console.debug(`[new-session-submit] orphan worktree removed directory=${createdDir}`))
              .catch((err) =>
                console.warn(`[new-session-submit] orphan worktree remove failed directory=${createdDir}`, err),
              )
          }
          const scope = entry.sessionID
            ? { dir: base64Encode(entry.sessionDirectory!), id: entry.sessionID }
            : submittedScope
          if (!entry.created && entry.creation.projectTask && !pendingProjectTaskMount(currentDirectory).taskID) {
            setPendingProjectTaskMount(currentDirectory, entry.creation.projectTask)
          }
          pendingSessionSubmissions.finish(submissionKey)
          attachments.restore(captured, { scope, cursor: input.promptLength(currentPrompt), reason: "pending-edit" })
          input.resetInputUndo(currentPrompt, input.promptLength(currentPrompt))
          input.setMode(mode)
        },
      })
      resetEarly()
      const owned = pendingSessionSubmissions.entries[submissionKey]
      if (earlyDirectory) {
        // Warm the markdown cache so the timeline's first paint is the final
        // render, not the raw-text fallback. Session creation runs in
        // parallel (see `run` below); the optimistic message is the only data
        // written before the server answers, and no provisional session
        // record is invented. Entering the session route keeps the same
        // SessionRoute instance (draft and session share one <Route>).
        const md = userMessageMarkdownInput({ parts: preview.optimisticParts, expanded: false })
        const warmStarted = performance.now()
        const warm = md
          ? prewarmMarkdown({
              marked,
              text: md.text,
              cacheKey: md.cacheKey,
              highlight: "defer",
              timeoutMs: 600,
            })
          : Promise.resolve(false)
        seed = (async () => {
          await warm
          const live = pendingSessionSubmissions.entries[submissionKey]
          diagnose("preview-warm", {
            ms: Math.round(performance.now() - warmStarted),
            phase: live?.phase ?? "gone",
            created: !!live?.created,
          })
          if (!live || live !== owned) {
            console.warn(`[new-session-submit] entry gone during warm key=${submissionKey}; restoring input`)
            attachments.restore(captured, {
              scope: submittedScope,
              cursor: input.promptLength(currentPrompt),
              reason: "pending-edit",
            })
            input.resetInputUndo(currentPrompt, input.promptLength(currentPrompt))
            input.setMode(mode)
            return false
          }
          prepared = { ...preview, message: live.message }
          batch(() => {
            sync.session.optimistic.add({
              directory: sessionDirectory,
              sessionID: firstSessionID!,
              message: prepared!.message,
              parts: prepared!.optimisticParts,
            })
            navigatedEarly = true
            if (localSelection) local.session.promote(sessionDirectory, firstSessionID!, localSelection, ownsDraft())
            promoteDraft(firstSessionID!)
          })
          diagnose("preview-seeded", { sessionID: firstSessionID, messageID: firstMessageID, phase: live.phase })
          return true
        })()
      }
      diagnose("preview-ready", { messageID: firstMessageID })
    }

    const run = async (retry = false) => {
      if (sdk.url !== submissionServer || (retry && !pendingSessionSubmissions.retry(submissionKey))) return
      const attempt = early ? pendingSessionSubmissions.entries[submissionKey] : undefined
      if (early && !attempt) return
      const request = attempt?.creation ?? creation
      const channel = request.channel
      let target = attempt?.resolvedTarget ?? ("directory" in request.target ? request.target : undefined)
      const hadResolvedTarget = !!attempt?.resolvedTarget
      let session = createdSession
      let seeded = false
      try {
        if (isNewSession && !session && !earlyDirectory) {
          if (!target && "newWorktreeAt" in request.target && request.target.newWorktreeAt) {
            const directory = request.target.newWorktreeAt
            const createdWorktree = await targetClient(directory).worktree
              .create({ directory })
              .then((x) => x.data)
              .catch((err) => {
                if (early) throw err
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
            target = { directory: createdWorktree.directory }
            if (attempt) pendingSessionSubmissions.resolveTarget(submissionKey, target)
          }
          if (!target?.directory?.trim()) {
            diagnose("skip", { reason: "empty-worktree-directory" })
            if (early) throw new Error(language.t("prompt.toast.sessionCreateFailed.title"))
            showToast({
              variant: "error",
              title: language.t("prompt.toast.sessionCreateFailed.title"),
              description: "工作树目录配置错误，请重试",
            })
            return
          }
          sessionDirectory = target.directory
          client = targetClient(sessionDirectory)
          if (sessionDirectory !== currentDirectory) globalSync.child(sessionDirectory)
          if (!hadResolvedTarget && ownsDraft()) {
            input.onNewSessionWorktreeReset?.()
          }
        }

        if (!session && isNewSession) {
          performance.mark("submit:session-create:start")
          diagnose("session-create-start", { directory: sessionDirectory, advisor: channel?.advisor })
          const createSession = client.session.create.bind(client.session) as (
            parameters?: undefined,
            options?: {
              body?: {
                id?: string
                cwd?: string
                title?: string
                channel?: { kind: "acp" | "cli"; advisor: string; model?: string; mode?: string; acpSessionID?: string }
              }
            },
          ) => Promise<{ data?: Session }>
          const createBody = {
            ...(attempt ? { id: attempt.message.sessionID } : {}),
            ...(target?.cwd ? { cwd: target.cwd } : {}),
            ...(channel ? { channel } : {}),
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
          diagnose("session-create-end", {
            sessionID: created?.id,
            directory: sessionDirectory,
            advisor: created?.channel?.advisor,
          })
          if (created) {
            // The optimistic message must be in place before binding.
            if (seed && !(await seed)) {
              diagnose("skip", { reason: "seed-abandoned", sessionID: created.id })
              return
            }
            // Older servers (e.g. official builds on an SSH host) ignore the
            // client-minted id. Move the optimistic message to the server's id
            // and retarget the tab; only these servers rebuild the timeline.
            if (navigatedEarly && firstSessionID && created.id !== firstSessionID) {
              console.warn(
                `[submit] server ignored client session id requested=${firstSessionID} created=${created.id} directory=${sessionDirectory}`,
              )
              const active = params.id === firstSessionID && sdk.directory === sessionDirectory
              const message = { ...prepared!.message, sessionID: created.id }
              prepared = {
                ...buildRequestParts({
                  prompt: submittedPrompt,
                  context: currentContext,
                  images,
                  text,
                  sessionID: created.id,
                  messageID: firstMessageID!,
                  sessionDirectory,
                  gptProBackground,
                }),
                message,
              }
              batch(() => {
                sync.session.optimistic.remove({ directory: sessionDirectory, sessionID: firstSessionID, messageID: firstMessageID! })
                sync.session.optimistic.add({
                  directory: sessionDirectory,
                  sessionID: created.id,
                  message,
                  parts: prepared!.optimisticParts,
                })
                void sessionTabs.remove({ directory: sessionDirectory, id: firstSessionID }, "deleted", { navigate: false })
                if (localSelection) local.session.promote(sessionDirectory, created.id, localSelection, active)
                handoffCreatedSession({
                  tab: { directory: sessionDirectory, id: created.id },
                  active,
                  tabs: sessionTabs,
                  navigate,
                })
              })
            }
            batch(() => {
              if (attempt) pendingSessionSubmissions.promote(submissionKey, sessionDirectory, created.id)
              sync.session.created({ directory: sessionDirectory, info: created })
            })
            session = created
            createdSession = created
            if (shouldAutoAccept) permission.enableAutoAccept(session.id, sessionDirectory)
            const sessionID = session.id
            if (early && !prepared && route === "prompt") {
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

            if (request.projectTask) {
              const { taskID, inject } = request.projectTask
              if (!attempt && pendingProjectTaskMount(currentDirectory) === pendingMount) {
                takePendingProjectTaskMount(currentDirectory)
              }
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
            // Hand the model/agent selection over together with the draft promotion,
            // so the draft composer never shows a gap between the two.
            if (!navigatedEarly)
              batch(() => {
                if (localSelection) local.session.promote(sessionDirectory, sessionID, localSelection, ownsDraft())
                promoteDraft(sessionID)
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
          // The draft carries exactly the chips this route sends (see carriedAttachments).
          const carried = carriedAttachments(captured, route)
          const draft: FollowupDraft = {
            sessionID: session.id,
            sessionDirectory,
            prompt: submittedPrompt,
            context: carried.context,
            agent,
            model,
            variant,
            gptProBackground,
            ...(activeChannel ? { channel: { advisor: activeChannel.advisor } } : {}),
          }

          const scopeResetAction = () => {
            diagnose("attachments-consumed", { phase: "deferred", route })
            attachments.consume(captured, route, submittedScope, "deferred")
          }

          const clearInput = (phase: ConsumePhase = "sync") => {
            if (early) return
            if (deferScopeReset) pendingScopeReset = scopeResetAction
            else {
              diagnose("attachments-consumed", { phase, route })
              attachments.consume(captured, route, submittedScope, phase)
            }
            input.resetInputUndo()
            input.setMode("normal")
            input.setPopover(null)
          }

          const restoreInput = (error?: unknown) => {
            if (early && pendingSessionSubmissions.entries[submissionKey]) {
              pendingSessionSubmissions.fail(submissionKey, error ? errorMessage(error) : language.t("prompt.toast.promptSendFailed.description"))
              return
            }
            const scope = early ? { dir: base64Encode(sessionDirectory), id: session.id } : submittedScope
            if (route !== "shell" && input.onQueue && prompt.dirty(scope)) {
              // A newer draft owns this composer. Keep the interrupted send
              // separately so both texts can be recovered without replaying.
              input.onQueue(draft, { paused: true })
              console.info(`[prompt-submit] interrupted draft preserved in paused queue session=${session.id}`)
              return
            }
            attachments.restore(captured, { scope, cursor: input.promptLength(currentPrompt), reason: "send-failed" })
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
            clearInput("queue")
            return
          }

          if (!early || isCurrentSubmission()) input.onSubmit?.(session.id, options)

          if (route === "shell") {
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
                restoreInput(err)
              })
            // session.shell resolves only when the turn ends; release the
            // pending entry once the request is dispatched so the composer
            // stays usable for the whole run.
            if (early) pendingSessionSubmissions.finish(submissionKey)
            return
          }

          if (route === "command" && customCommand) {
            const [, ...args] = text.split(" ")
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
                  parts: imageRequestParts(images),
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
                restoreInput(err)
              })
            // session.command resolves only when the turn ends; release the
            // pending entry once the request is dispatched so the composer
            // stays usable for the whole run.
            if (early) pendingSessionSubmissions.finish(submissionKey)
            return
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

          // For a deferred draft-promotion reset, chips stay visible on the draft
          // composer until the route commits (scopeResetAction consumes them).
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
            if (stop) await stop.promise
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
                // Ask the server to gracefully restart the in-flight step and
                // serve the posted prompt immediately; backend Runner keeps the
                // session busy throughout without emitting a spurious idle.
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
              restoreInput(err)
            })
        }
        return send(session)
      } catch (err) {
        if (!early) throw err
        console.warn(
          `[new-session-submit] create failed key=${submissionKey} session=${firstSessionID ?? "none"} seeded=${String(navigatedEarly)} error=${errorMessage(err)}`,
        )
        pendingSessionSubmissions.fail(submissionKey, errorMessage(err))
      }
    }
    // `run` creates the session while `seed` warms markdown and inserts the
    // optimistic message; `run` waits for `seed` before binding and sending.
    return run()
  }

  const handleSubmit = async (event: Event, options?: SubmitOptions) => {
    if (params.id) return submit(event, options)
    event.preventDefault()
    const key = pendingSessionKey(sdk.url, sdk.directory, params.draftID)
    const claim = pendingSessionSubmissions.claim(key)
    if (!claim.ok) {
      const existing = claim.entry
      console.debug(`[new-session-submit] resubmit blocked key=${key} phase=${existing?.phase ?? "in-flight"}`)
      if (existing?.phase === "failed") {
        showToast({
          title: language.t("prompt.toast.promptSendFailed.title"),
          description: existing.error ?? language.t("prompt.toast.promptSendFailed.description"),
        })
      }
      return
    }
    console.debug(`[new-session-submit] claim acquired key=${key}`)
    try {
      return await submit(event, options)
    } finally {
      pendingSessionSubmissions.release(key)
      console.debug(`[new-session-submit] claim released key=${key}`)
    }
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
