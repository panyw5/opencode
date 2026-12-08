import { For, Show, createEffect, createMemo, on, onCleanup, onMount, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import type { Session, SessionFork, SessionForkCapabilities, SessionForkPreview } from "@opencode-ai/sdk/v2/client"
import { Dialog } from "@opencode-ai/ui/dialog"
import { Button } from "@opencode-ai/ui/button"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { useNavigate } from "@solidjs/router"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { useGlobalSDK } from "@/context/global-sdk"
import { useLayout } from "@/context/layout"
import { useLanguage } from "@/context/language"
import { domainFromDirectory } from "@/pages/layout/extra-agents"
import { useSessionGraph } from "@/context/session-graph"
import { extractPromptFromParts } from "@/utils/prompt"
import { v2ForkParts } from "./fork-draft"
import { forkJournalKey, unscopedPendingRequest, type SessionGraphScope } from "./scope"
import {
  canRetryFork,
  nativeSeedAlternative,
  forkFailure,
  supportsAnchor,
  isPreflightFailure,
  type FrozenForkRequest,
  type ForkAnchor,
  type ForkStrategy,
  type ForkTarget,
} from "./fork-state"
import "./session-graph.css"

export type ForkMessage = { id: string; text: string; role: "user" | "assistant"; store: "legacy" | "v2" }
export type ForkDialogProps = SessionGraphScope & {
  sessionID: string
  anchor?: ForkAnchor
  messages?: ForkMessage[]
  onCreated?: (session: Session, anchor: ForkAnchor) => void
}

export function DialogForkBranch(props: ForkDialogProps) {
  const language = useLanguage()
  const global = useGlobalSDK()
  const layout = useLayout()
  const dialog = useDialog()
  const navigate = useNavigate()
  const graph = useSessionGraph()
  const runtime = global.forDomain(domainFromDirectory(props.directory))
  const client = runtime.createClient({ directory: props.directory, throwOnError: true })
  const scope: SessionGraphScope = { directory: props.directory, workspace: props.workspace }
  const journalKey = forkJournalKey(runtime.url, domainFromDirectory(props.directory), props.sessionID, scope.workspace)
  const requests = graph.journal
  const journal = requests.state
  const journalReady = requests.ready
  const [state, setState] = createStore({
    source: undefined as Session | undefined,
    capabilities: undefined as SessionForkCapabilities | undefined,
    strategy: "" as ForkStrategy | "",
    anchor: props.anchor ?? ({ kind: "end", basis: "local-snapshot" } as ForkAnchor),
    backend: "native" as "native" | "acp",
    advisor: "codex" as NonNullable<ForkTarget["advisor"]>,
    preview: undefined as SessionForkPreview | undefined,
    consent: false,
    busy: false,
    error: "",
    operation: undefined as SessionFork | undefined,
    cancelled: false,
    request: undefined as FrozenForkRequest | undefined,
    unscopedRequest: "",
  })
  let disposed = false
  let generation = 0
  onCleanup(() => {
    disposed = true
    generation++
  })
  onMount(async () => {
    try {
      const [source, capabilities] = await Promise.all([
        client.session.get({ ...scope, sessionID: props.sessionID }),
        client.session.forkCapabilities({ ...scope, sessionID: props.sessionID }),
      ])
      if (!disposed) setState({ source: source.data, capabilities: capabilities.data })
    } catch (error) {
      if (!disposed) setState("error", forkFailure(error).message)
    }
  })
  createEffect(
    on(journalReady, (ready) => {
      if (!ready) return
      const pending = untrack(() => journal.entries[journalKey])
      if (!pending) {
        const legacy = untrack(() =>
          unscopedPendingRequest(
            journal.entries,
            runtime.url,
            domainFromDirectory(props.directory),
            props.sessionID,
            scope.workspace,
          ),
        )
        if (legacy) setState("unscopedRequest", legacy)
        return
      }
      setState({
        request: pending.request,
        strategy: pending.request.strategy,
        anchor: pending.request.anchor,
        backend: pending.request.target.backend,
      })
      if (pending.forkID) void inspect(pending.forkID).catch(failure)
    }),
  )
  const choices = createMemo(() => [
    {
      value: "end:local-snapshot",
      anchor: { kind: "end", basis: "local-snapshot" } as ForkAnchor,
      label: language.t("sessionGraph.anchor.local"),
    },
    {
      value: "end:agent-tail",
      anchor: { kind: "end", basis: "agent-tail" } as ForkAnchor,
      label: language.t("sessionGraph.anchor.remote"),
    },
    ...(props.messages ?? []).map((message) => ({
      value: `${message.store}:${message.id}:${message.role === "user" ? "before" : "after"}`,
      anchor: {
        kind: "message",
        store: message.store,
        messageID: message.id,
        side: message.role === "user" ? "before" : "after",
      } as ForkAnchor,
      label: `${language.t(message.role === "user" ? "sessionGraph.anchor.before" : "sessionGraph.anchor.after")} · ${message.text || message.id}`,
    })),
    ...(props.anchor?.kind === "message" &&
    !(props.messages ?? []).some((message) => message.id === (props.anchor as { messageID: string }).messageID)
      ? [
          {
            value: "message:initial",
            anchor: props.anchor,
            label: `${language.t(props.anchor.side === "before" ? "sessionGraph.anchor.before" : "sessionGraph.anchor.after")} · ${props.anchor.messageID}`,
          },
        ]
      : []),
  ])
  const anchorValue = () =>
    choices().find((choice) => JSON.stringify(choice.anchor) === JSON.stringify(state.anchor))?.value
  const capability = () => state.capabilities?.strategies.find((item) => item.strategy === state.strategy)
  const allowed = () => {
    const value = capability()
    return !!value && supportsAnchor(value, state.anchor)
  }
  const locked = () => !journalReady() || state.busy || !!state.request || !!state.unscopedRequest
  const target = (): ForkTarget =>
    state.strategy === "acp-native"
      ? {
          backend: "acp",
          advisor: state.source?.channel?.advisor,
          model: state.source?.channel?.model,
          mode: state.source?.channel?.mode,
        }
      : state.strategy === "context-seed" && state.backend === "acp"
        ? { backend: "acp", advisor: state.advisor }
        : { backend: "native" }
  const resetPreview = () => {
    generation++
    setState({ preview: undefined, consent: false, error: "" })
  }
  const open = async (session: Session, anchor: ForkAnchor) => {
    if (props.onCreated) {
      dialog.close()
      props.onCreated(session, anchor)
      return
    }
    if (anchor.kind === "message" && anchor.side === "before") {
      const parts = await (async () => {
        if (anchor.store === "legacy") {
          const result = await client.session.message({
            ...scope,
            sessionID: props.sessionID,
            messageID: anchor.messageID,
          })
          if (result.data?.info.role !== "user") throw new Error(language.t("sessionGraph.anchorUnavailable"))
          return result.data.parts
        }
        let cursor: string | undefined
        const seen = new Set<string>()
        do {
          const result = await client.v2.session.messages({
            ...scope,
            sessionID: props.sessionID,
            cursor,
            limit: 100,
            order: "desc",
          })
          const message = result.data?.items.find((item) => item.id === anchor.messageID)
          if (message?.type === "user") return v2ForkParts(message)
          cursor = result.data?.cursor.next
          if (cursor && seen.has(cursor)) break
          if (cursor) seen.add(cursor)
        } while (cursor)
        throw new Error(language.t("sessionGraph.anchorUnavailable"))
      })()
      if (disposed) return
      await graph.draft(
        session.directory,
        session.id,
        extractPromptFromParts(parts, {
          directory: session.directory,
          attachmentName: language.t("common.attachment"),
        }),
      )
    }
    if (disposed) return
    dialog.close()
    layout.sessionBar.open(session.directory, session.id, session.title, session.parentID)
    navigate(`/${base64Encode(session.directory)}/session/${session.id}`)
  }
  const forgetRequest = () => {
    requests.forget(journalKey, state.request?.requestID)
  }
  const inspect = async (forkID: string) => {
    const result = await client.session.forkOperation({ ...scope, forkID })
    if (state.request) requests.inspected(journalKey, state.request.requestID, forkID)
    if (!disposed && result.data) {
      console.debug(
        `[session-graph] fork operation source=${props.sessionID} fork=${forkID} status=${result.data.status} code=${result.data.error?.code ?? "none"}`,
      )
      setState("operation", result.data)
    }
    return result.data
  }
  const failure = async (error: unknown) => {
    const detail = forkFailure(error)
    console.debug(
      `[session-graph] fork failed source=${props.sessionID} code=${detail.code ?? "unknown"} request=${state.request?.requestID ?? "preview"}`,
    )
    if (disposed) return
    setState("error", `${detail.code ? `${detail.code}: ` : ""}${detail.message}`)
    if (!detail.forkID && isPreflightFailure(detail.code)) {
      forgetRequest()
      setState({ request: undefined, preview: undefined, consent: false })
    }
    if (detail.forkID) await inspect(detail.forkID).catch(() => undefined)
  }
  const preview = async () => {
    if (!state.strategy || !allowed() || locked()) return
    const token = ++generation
    setState({ busy: true, error: "", preview: undefined, consent: false })
    try {
      const result = await client.session.forkPreview({
        ...scope,
        sessionID: props.sessionID,
        requestID: crypto.randomUUID(),
        strategy: state.strategy,
        anchor: state.anchor,
        target: target(),
      })
      if (!disposed && token === generation) setState("preview", result.data)
    } catch (error) {
      await failure(error)
    } finally {
      if (!disposed && token === generation) setState("busy", false)
    }
  }
  const create = async () => {
    if (
      !journalReady() ||
      !!state.unscopedRequest ||
      state.busy ||
      state.cancelled ||
      state.operation ||
      (!state.request && (!state.preview || !state.strategy || !allowed()))
    )
      return
    if (!state.request) {
      if (state.strategy === "context-seed" && (!state.consent || !state.preview?.previewHash)) return
      setState("request", {
        requestID: crypto.randomUUID(),
        strategy: state.strategy as ForkStrategy,
        anchor: state.anchor,
        target: target(),
        expectedSnapshot: state.preview!.snapshot,
        seedConsent:
          state.strategy === "context-seed"
            ? { previewHash: state.preview!.previewHash!, acceptOmissions: state.consent }
            : undefined,
      })
      if (!requests.begin(journalKey, { ...state.request! })) {
        setState("request", journal.entries[journalKey]?.request)
        return
      }
    }
    console.debug(
      `[session-graph] fork create source=${props.sessionID} strategy=${state.request!.strategy} request=${state.request!.requestID}`,
    )
    setState({ busy: true, error: "" })
    try {
      const result = await client.session.fork({ ...scope, sessionID: props.sessionID, ...state.request! })
      if (result.data) {
        if (result.data.fork && result.data.fork.status !== "ready") await inspect(result.data.fork.id)
        else {
          if (!disposed) await open(result.data, state.request!.anchor)
          forgetRequest()
        }
      }
    } catch (error) {
      await failure(error)
    } finally {
      if (!disposed) setState("busy", false)
    }
  }
  const operate = async (action: "inspect" | "retry" | "cancel") => {
    const operation = state.operation
    if (!operation || state.busy) return
    setState({ busy: true, error: "" })
    try {
      if (action === "retry") await client.session.forkRetry({ ...scope, forkID: operation.id })
      if (action === "cancel") {
        await client.session.forkCancel({ ...scope, forkID: operation.id })
        forgetRequest()
        if (!disposed) setState("cancelled", true)
      }
      const next = await inspect(operation.id)
      if (!disposed && next?.status === "ready") {
        const result = await client.session.get({
          ...scope,
          workspace: next.target.workspaceID ?? scope.workspace,
          directory: next.target.directory,
          sessionID: next.targetSessionID,
        })
        if (!disposed && result.data) {
          await open(result.data, next.requestedAnchor)
          forgetRequest()
        }
      }
    } catch (error) {
      await failure(error)
    } finally {
      if (!disposed) setState("busy", false)
    }
  }
  const chooseNativeSeed = () => {
    if (state.busy || !nativeSeedAlternative(state.operation)) return
    // This is a new, explicit request with a new preview/consent, never a
    // downgrade or retry of the operation holding the remote identity.
    forgetRequest()
    generation++
    setState({
      strategy: "context-seed",
      backend: "native",
      request: undefined,
      operation: undefined,
      anchor:
        state.anchor.kind === "end" && state.anchor.basis === "agent-tail"
          ? { kind: "end", basis: "local-snapshot" }
          : state.anchor,
      preview: undefined,
      consent: false,
      cancelled: false,
      error: "",
    })
  }
  return (
    <Dialog title={language.t("sessionGraph.create")} size="large">
      <div class="session-fork-form">
        <Show when={state.unscopedRequest}>
          <p role="alert">
            {language.t("sessionGraph.unscopedRequest")} <code>{state.unscopedRequest}</code>
          </p>
        </Show>
        <Show when={scope.workspace}>
          <p class="session-graph-muted">
            {language.t("sessionGraph.workspace")}: <code>{scope.workspace}</code>
          </p>
        </Show>
        <p class="session-graph-muted">{state.source?.title ?? props.sessionID}</p>
        <p>{language.t("sessionGraph.diskWarning")}</p>
        <Show when={state.source?.external}>
          <p>{language.t("sessionGraph.readonlyWarning")}</p>
        </Show>
        <fieldset disabled={locked()}>
          <label>
            {language.t("sessionGraph.anchor.title")}
            <select
              value={anchorValue()}
              onChange={(event) => {
                resetPreview()
                setState("anchor", choices().find((choice) => choice.value === event.currentTarget.value)!.anchor)
              }}
            >
              <For each={choices()}>{(choice) => <option value={choice.value}>{choice.label}</option>}</For>
            </select>
          </label>
          <label>
            {language.t("sessionGraph.strategy.title")}
            <select
              value={state.strategy}
              onChange={(event) => {
                resetPreview()
                setState("strategy", event.currentTarget.value as ForkStrategy)
              }}
            >
              <option value="">{language.t("sessionGraph.strategy.choose")}</option>
              <For each={state.capabilities?.strategies}>
                {(item) => (
                  <option value={item.strategy} disabled={item.availability === "unavailable"}>
                    {language.t(`sessionGraph.strategy.${item.strategy}`)}
                  </option>
                )}
              </For>
            </select>
          </label>
          <Show when={capability()}>
            {(item) => (
              <p class="session-graph-muted">
                {language.t(`sessionGraph.availability.${item().availability}`)} · {item().reason}
                <Show when={!allowed()}> · {language.t("sessionGraph.anchor.unsupported")}</Show>
              </p>
            )}
          </Show>
          <Show when={state.strategy === "acp-native"}>
            <p>{language.t("sessionGraph.acpWarning")}</p>
          </Show>
          <Show when={state.strategy === "context-seed"}>
            <p>{language.t("sessionGraph.seedWarning")}</p>
            <label>
              {language.t("sessionGraph.target")}
              <select
                value={state.backend}
                onChange={(event) => {
                  resetPreview()
                  setState("backend", event.currentTarget.value as "native" | "acp")
                }}
              >
                <option value="native">OpenCode</option>
                <option value="acp">ACP</option>
              </select>
            </label>
            <Show when={state.backend === "acp"}>
              <label>
                {language.t("sessionGraph.advisor")}
                <select
                  value={state.advisor}
                  onChange={(event) => {
                    resetPreview()
                    setState("advisor", event.currentTarget.value as typeof state.advisor)
                  }}
                >
                  <For
                    each={[
                      "codex",
                      "claude",
                      "grok",
                      "dsh",
                      "pi",
                      "cline",
                      "droid",
                      "qoder",
                      "antigravity",
                      "devin",
                      "kiro",
                    ]}
                  >
                    {(advisor) => <option value={advisor}>{advisor}</option>}
                  </For>
                </select>
              </label>
              <p class="session-graph-muted">{language.t("sessionGraph.targetCheck")}</p>
            </Show>
          </Show>
        </fieldset>
        <Show when={state.preview}>
          {(preview) => (
            <div class="session-fork-preview">
              <p>{language.t("sessionGraph.previewReady")}</p>
              <Show when={preview().text}>
                <pre>{preview().text}</pre>
              </Show>
              <Show when={preview().omissions.length}>
                <p>{language.t("sessionGraph.omissions")}</p>
                <ul>
                  <For each={preview().omissions}>{(item) => <li>{item}</li>}</For>
                </ul>
              </Show>
              <Show when={state.strategy === "context-seed"}>
                <label class="session-graph-check">
                  <input
                    type="checkbox"
                    checked={state.consent}
                    disabled={locked()}
                    onChange={(event) => setState("consent", event.currentTarget.checked)}
                  />
                  {language.t("sessionGraph.consent")}
                </label>
              </Show>
            </div>
          )}
        </Show>
        <Show when={state.request}>
          <p class="session-graph-muted">
            {language.t("sessionGraph.requestLocked")} <code>{state.request?.requestID}</code>
          </p>
        </Show>
        <Show when={state.operation}>
          {(operation) => (
            <section aria-live="polite">
              <p>
                {language.t(`sessionGraph.fork.${operation().status}`)} · {operation().phase}
              </p>
              <Show when={operation().error}>
                {(error) => (
                  <p class="session-graph-error">
                    {error().code}: {error().message}
                  </p>
                )}
              </Show>
              <Show when={nativeSeedAlternative(operation())}>
                <p>{language.t("sessionGraph.restoreFailed")}</p>
                <Button disabled={state.busy} onClick={chooseNativeSeed}>
                  {language.t("sessionGraph.nativeSeedAlternative")}
                </Button>
              </Show>
              <Show when={operation().remoteOutcome === "unknown"}>
                <p>{language.t("sessionGraph.unknownOutcome")}</p>
              </Show>
              <div class="session-graph-actions">
                <Button disabled={state.busy} onClick={() => void operate("inspect")}>
                  {language.t("sessionGraph.checkOperation")}
                </Button>
                <Button
                  disabled={state.busy || !canRetryFork(operation()) || state.cancelled}
                  onClick={() => void operate("retry")}
                >
                  {language.t("sessionGraph.retryOperation")}
                </Button>
                <Button
                  disabled={state.busy || operation().status === "ready" || state.cancelled}
                  onClick={() => void operate("cancel")}
                >
                  {language.t("common.cancel")}
                </Button>
              </div>
            </section>
          )}
        </Show>
        <Show when={state.error}>
          <p role="alert" class="session-graph-error">
            {state.error}
          </p>
        </Show>
        <div class="session-graph-actions">
          <Button disabled={!allowed() || locked()} onClick={() => void preview()}>
            {language.t("sessionGraph.preview")}
          </Button>
          <Button
            variant="primary"
            disabled={
              state.busy ||
              !!state.unscopedRequest ||
              !!state.operation ||
              state.cancelled ||
              (!state.request && (!state.preview || (state.strategy === "context-seed" && !state.consent)))
            }
            onClick={() => void create()}
          >
            {state.busy
              ? language.t("common.loading")
              : language.t(state.request ? "sessionGraph.retryRequest" : "sessionGraph.create")}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}
