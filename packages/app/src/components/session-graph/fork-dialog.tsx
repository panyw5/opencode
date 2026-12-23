import { For, Show, createEffect, createMemo, on, onCleanup, onMount, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import { enabledCliAdvisors, forksOnFirstInput, type LocalAgentToggles } from "@opencode-ai/util/cli-capabilities"
import { loadLocalAgentToggles, readyChannels } from "../session-channel-picker"
import { usePlatform } from "@/context/platform"
import type { Session, SessionFork, SessionForkCapabilities, SessionForkPreview } from "@opencode-ai/sdk/v2/client"
import { Dialog } from "@opencode-ai/ui/dialog"
import { Button } from "@opencode-ai/ui/button"
import { Select } from "@opencode-ai/ui/select"
import { showToast } from "@opencode-ai/ui/toast"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { useNavigate } from "@solidjs/router"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { useGlobalSDK } from "@/context/global-sdk"
import { useLayout } from "@/context/layout"
import { useLanguage } from "@/context/language"
import { domainFromDirectory } from "@/pages/layout/extra-agents"
import { useSessionGraph } from "@/context/session-graph"
import { extractPromptFromParts } from "@/utils/prompt"
import { loadForkDraftParts } from "./fork-draft"
import { forkJournalKey, unscopedPendingRequest, type SessionGraphScope } from "./scope"
import {
  canRetryFork,
  nativeSeedAlternative,
  forkFailure,
  supportsAnchor,
  isPreflightFailure,
  nativeFork,
  referenceForkAvailable,
  referenceAfterOperation,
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
  automatic?: boolean
}

export function DialogForkBranch(props: ForkDialogProps) {
  const language = useLanguage()
  const global = useGlobalSDK()
  const layout = useLayout()
  const dialog = useDialog()
  const navigate = useNavigate()
  const graph = useSessionGraph()
  const platform = usePlatform()
  const runtime = global.forDomain(domainFromDirectory(props.directory))
  const client = runtime.createClient({ directory: props.directory, throwOnError: true })
  const scope: SessionGraphScope = { directory: props.directory, workspace: props.workspace }
  const journalKey = forkJournalKey(runtime.url, domainFromDirectory(props.directory), props.sessionID, scope.workspace)
  const requests = graph.journal
  const journal = requests.state
  const journalReady = requests.ready
  const [state, setState] = createStore({
    config: undefined as Parameters<typeof readyChannels>[0],
    local: {} as LocalAgentToggles,
    source: undefined as Session | undefined,
    capabilities: undefined as SessionForkCapabilities | undefined,
    strategy: "" as ForkStrategy | "",
    anchor: props.anchor ?? ({ kind: "end", basis: "local-snapshot" } as ForkAnchor),
    backend: "native" as ForkTarget["backend"],
    advisor: "codex" as NonNullable<ForkTarget["advisor"]>,
    preview: undefined as SessionForkPreview | undefined,
    consent: false,
    busy: false,
    error: "",
    operation: undefined as SessionFork | undefined,
    cancelled: false,
    request: undefined as FrozenForkRequest | undefined,
    unscopedRequest: "",
    automatic: !!props.automatic,
    advanced: !props.automatic,
    reference: false,
  })
  let disposed = false
  let generation = 0
  let autoStarted = false
  onCleanup(() => {
    disposed = true
    generation++
  })
  onMount(async () => {
    void loadLocalAgentToggles(platform.cliAgents).then(local => {
      if (!disposed) setState("local", local)
    })
    void client.config.get(scope).then(result => {
      if (!disposed && result.data) setState("config", result.data)
    }).catch(() => console.warn("[fork] unable to load channel options"))
    try {
      const [source, capabilities] = await Promise.all([
        client.session.get({ ...scope, sessionID: props.sessionID }),
        client.session.forkCapabilities({ ...scope, sessionID: props.sessionID }),
      ])
      if (!source.data || !capabilities.data) throw new Error(language.t("sessionGraph.fork.failed"))
      if (!disposed) setState({ source: source.data, capabilities: capabilities.data })
    } catch (error) {
      if (!disposed) setState({ automatic: false, error: forkFailure(error).message })
    }
  })
  createEffect(
    on([journalReady, () => requests.running[journalKey]], ([ready, running]) => {
      if (!ready || running || untrack(() => state.busy || !!state.request)) return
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
        advisor: pending.request.target.advisor ?? "codex",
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
  const targets = (backend: ForkTarget["backend"]) => {
    if (!state.config || backend === "native") return []
    return backend === "cli"
      ? enabledCliAdvisors(state.config, state.local)
      : readyChannels(state.config, state.local).map(item => item.id)
  }
  const allowed = () => {
    if (state.strategy === "context-seed" && state.backend !== "native" && !targets(state.backend).some(id => id === state.advisor)) return false
    const value = capability()
    return !!value && supportsAnchor(value, state.anchor)
  }
  const referenceAllowed = () =>
    state.capabilities?.strategies.some((item) => item.strategy === "context-seed" && supportsAnchor(item, state.anchor))
  const locked = () =>
    !journalReady() || requests.running[journalKey] || state.busy || !!state.request || !!state.unscopedRequest
  const target = (): ForkTarget =>
    state.strategy === "acp-native" || state.strategy === "cli-native"
      ? nativeFork(state.source?.channel).target
      : state.strategy === "context-seed" && state.backend !== "native"
        ? { backend: state.backend, advisor: state.advisor }
        : { backend: "native" }
  const resetPreview = () => {
    generation++
    setState({ preview: undefined, consent: false, error: "", reference: false })
  }
  const open = async (session: Session, anchor: ForkAnchor) => {
    if (disposed) return
    const source = state.source?.channel
    if (session.channel?.kind === "cli" && source?.kind === "cli" && source.mode && source.mode !== "restricted") {
      showToast({ title: language.t("sessionGraph.cliRestrictedFork") })
    }
    if (anchor.kind === "end" && state.strategy === "cli-native" && forksOnFirstInput(session.channel?.advisor) && !session.channel?.cliSessionID)
      showToast({ title: language.t("sessionGraph.deferredFork") })
    if (anchor.kind === "message" && anchor.side === "before") {
      try {
        const parts = await loadForkDraftParts({
          client,
          scope,
          sourceSessionID: props.sessionID,
          anchor,
          unavailableMessage: language.t("sessionGraph.anchorUnavailable"),
        })
        if (disposed) return
        await graph.draft(
          session.directory,
          session.id,
          extractPromptFromParts(parts, {
            directory: session.directory,
            attachmentName: language.t("common.attachment"),
          }),
        )
      } catch (error) {
        console.debug(`[session-graph] fork draft unavailable source=${props.sessionID}`, error)
        if (!disposed) showToast({ title: language.t("sessionGraph.anchorUnavailable") })
      }
    }
    if (disposed) return
    dialog.close()
    layout.sessionBar.open(session.directory, session.id, session.title, session.parentID)
    navigate(`/${base64Encode(session.directory)}/session/${session.id}`)
  }
  const forgetRequest = () => {
    requests.forget(journalKey, state.request?.requestID)
  }
  const pendingForkID = () => journal.entries[journalKey]?.forkID
  const inspect = async (forkID: string) => {
    if (state.request) requests.inspected(journalKey, state.request.requestID, forkID)
    const result = await client.session.forkOperation({ ...scope, forkID })
    if (!disposed && result.data) {
      console.debug(
        `[session-graph] fork operation source=${props.sessionID} fork=${forkID} status=${result.data.status} code=${result.data.error?.code ?? "none"}`,
      )
      setState({ operation: result.data, reference: props.automatic === true && referenceAfterOperation(result.data) })
    }
    return result.data
  }
  const failure = async (error: unknown) => {
    const detail = forkFailure(error)
    console.debug(
      `[session-graph] fork failed source=${props.sessionID} code=${detail.code ?? "unknown"} request=${state.request?.requestID ?? "preview"}`,
    )
    if (!detail.forkID && !pendingForkID() && (isPreflightFailure(detail.code) || referenceForkAvailable(detail.code))) {
      forgetRequest()
      if (!disposed) setState({ request: undefined, preview: undefined, consent: false })
    }
    if (detail.forkID && state.request) requests.inspected(journalKey, state.request.requestID, detail.forkID)
    if (disposed) return
    setState("error", `${detail.code ? `${detail.code}: ` : ""}${detail.message}`)
    if (detail.forkID) {
      await inspect(detail.forkID).catch(() => undefined)
    } else if (props.automatic && !state.request && referenceForkAvailable(detail.code)) {
      setState("reference", true)
    }
  }
  const preview = async (requestID = crypto.randomUUID()) => {
    if (!state.strategy || !allowed() || locked()) return
    const token = ++generation
    setState({ busy: true, error: "", preview: undefined, consent: false, reference: false })
    try {
      const result = await client.session.forkPreview({
        ...scope,
        sessionID: props.sessionID,
        requestID,
        strategy: state.strategy,
        anchor: state.anchor,
        target: target(),
      })
      if (!result.data?.snapshot) throw new Error(language.t("sessionGraph.fork.failed"))
      if (!disposed && token === generation) {
        setState("preview", result.data)
        return true
      }
    } catch (error) {
      await failure(error)
    } finally {
      if (!disposed && token === generation) setState("busy", false)
    }
  }
  const create = async (requestID = crypto.randomUUID()) => {
    if (
      !journalReady() ||
      !!state.unscopedRequest ||
      requests.running[journalKey] ||
      state.busy ||
      state.cancelled ||
      pendingForkID() ||
      state.operation ||
      (!state.request && (!state.preview || !state.strategy || !allowed()))
    )
      return
    if (!state.request) {
      if (state.strategy === "context-seed" && (!state.consent || !state.preview?.previewHash)) return
      setState("request", {
        requestID,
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
    const release = requests.claim(journalKey)
    if (!release) return
    console.debug(
      `[session-graph] fork create source=${props.sessionID} strategy=${state.request!.strategy} request=${state.request!.requestID}`,
    )
    setState({ busy: true, error: "" })
    try {
      const result = await client.session.fork({ ...scope, sessionID: props.sessionID, ...state.request! })
      if (!result.data?.id || !result.data.directory) throw new Error(language.t("sessionGraph.fork.failed"))
      if (result.data.fork && result.data.fork.status !== "ready") await inspect(result.data.fork.id)
      else {
        await open(result.data, state.request!.anchor)
        forgetRequest()
      }
    } catch (error) {
      await failure(error)
    } finally {
      release()
      if (!disposed) setState("busy", false)
    }
  }
  const operate = async (action: "inspect" | "retry" | "cancel") => {
    const operation = state.operation
    const forkID = operation?.id ?? pendingForkID()
    if (!forkID || state.busy) return
    setState({ busy: true, error: "" })
    try {
      if (action === "retry" && operation && canRetryFork(operation)) await client.session.forkRetry({ ...scope, forkID })
      if (action === "cancel" && operation) {
        const result = await client.session.forkCancel({ ...scope, forkID })
        if (result.data && result.data.remoteOutcome !== "unknown") forgetRequest()
        if (!disposed) setState("cancelled", true)
      }
      const next = await inspect(forkID)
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
    if (state.busy || !(state.reference || nativeSeedAlternative(state.operation))) return
    // This is a new, explicit request with a new preview/consent, never a
    // downgrade or retry of the operation holding the remote identity.
    forgetRequest()
    generation++
    setState({
      strategy: "context-seed",
      backend: "native",
      advanced: true,
      reference: false,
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
  createEffect(() => {
    if (!state.automatic || autoStarted || !state.source || !state.capabilities || !journalReady()) return
    autoStarted = true
    void (async () => {
      try {
        if (locked() || journal.entries[journalKey]) return
        const { strategy } = nativeFork(state.source?.channel)
        setState("strategy", strategy)
        if (!allowed() || (state.anchor.kind === "message" && state.anchor.store === "v2")) {
          setState({ error: language.t("sessionGraph.anchor.unsupported"), reference: true })
          return
        }
        const requestID = crypto.randomUUID()
        if (await preview(requestID)) await create(requestID)
      } finally {
        if (!disposed) setState("automatic", false)
      }
    })()
  })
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
        <Show when={state.automatic}>
          <p role="status">{language.t("sessionGraph.automaticBusy")}</p>
        </Show>
        <fieldset style={{ display: state.advanced ? undefined : "none" }} disabled={locked() || !state.advanced}>
          <div class="flex flex-col gap-1.5">
            <span class="text-12-medium text-text-weak">{language.t("sessionGraph.anchor.title")}</span>
            <Select
              triggerVariant="field"
              options={choices()}
              current={choices().find((choice) => choice.value === anchorValue())}
              value={(choice) => choice.value}
              label={(choice) => choice.label}
              optionDisabled={(choice) => !!capability() && !supportsAnchor(capability()!, choice.anchor)}
              disabled={locked() || !state.advanced}
              onSelect={(choice) => {
                if (!choice) return
                resetPreview()
                setState("anchor", choice.anchor)
              }}
              triggerProps={{ "aria-label": language.t("sessionGraph.anchor.title") }}
            />
          </div>
          <div class="flex flex-col gap-1.5">
            <span class="text-12-medium text-text-weak">{language.t("sessionGraph.strategy.title")}</span>
            <Select
              triggerVariant="field"
              placeholder={language.t("sessionGraph.strategy.choose")}
              options={state.capabilities?.strategies ?? []}
              current={(state.capabilities?.strategies ?? []).find((item) => item.strategy === state.strategy)}
              value={(item) => item.strategy}
              label={(item) => language.t(`sessionGraph.strategy.${item.strategy}`)}
              optionDisabled={(item) => item.availability === "unavailable"}
              disabled={locked() || !state.advanced}
              onSelect={(item) => {
                resetPreview()
                setState("strategy", (item?.strategy ?? "") as ForkStrategy)
              }}
              triggerProps={{ "aria-label": language.t("sessionGraph.strategy.title") }}
            />
          </div>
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
            <div class="flex flex-col gap-1.5">
              <span class="text-12-medium text-text-weak">{language.t("sessionGraph.target")}</span>
              <Select
                triggerVariant="field"
                options={[
                  { value: "native" as const, label: "OpenCode", disabled: false },
                  { value: "acp" as const, label: "ACP", disabled: !targets("acp").length },
                  { value: "cli" as const, label: "CLI", disabled: !targets("cli").length },
                ]}
                current={{
                  value: state.backend,
                  label: state.backend === "native" ? "OpenCode" : state.backend === "acp" ? "ACP" : "CLI",
                  disabled: false,
                }}
                value={(item) => item.value}
                label={(item) => item.label}
                optionDisabled={(item) => item.disabled}
                disabled={locked() || !state.advanced}
                onSelect={(item) => {
                  if (!item) return
                  resetPreview()
                  const backend = item.value as ForkTarget["backend"]
                  setState({ backend, advisor: targets(backend)[0] ?? "codex" })
                }}
                triggerProps={{ "aria-label": language.t("sessionGraph.target") }}
              />
            </div>
            <Show when={state.backend !== "native"}>
              <div class="flex flex-col gap-1.5">
                <span class="text-12-medium text-text-weak">{language.t("sessionGraph.advisor")}</span>
                <Select
                  triggerVariant="field"
                  options={targets(state.backend)}
                  current={state.advisor}
                  disabled={locked() || !state.advanced}
                  onSelect={(advisor) => {
                    if (!advisor) return
                    resetPreview()
                    setState("advisor", advisor as typeof state.advisor)
                  }}
                  triggerProps={{ "aria-label": language.t("sessionGraph.advisor") }}
                />
              </div>
              <p class="session-graph-muted">{language.t("sessionGraph.targetCheck")}</p>
            </Show>
          </Show>
        </fieldset>
        <Show when={state.advanced && state.preview}>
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
                  disabled={
                    state.busy || operation().status === "ready" || operation().phase === "cancelled" || state.cancelled
                  }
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
        <Show when={!state.automatic && state.reference && referenceAllowed()}>
          <Button disabled={state.busy} onClick={chooseNativeSeed}>
            {language.t("sessionGraph.nativeSeedAlternative")}
          </Button>
        </Show>
        <Show when={!state.automatic && (state.advanced || state.request)}>
          <div class="session-graph-actions">
            <Show when={state.advanced}>
              <Button disabled={!allowed() || locked()} onClick={() => void preview()}>
                {language.t("sessionGraph.preview")}
              </Button>
            </Show>
            <Show when={pendingForkID() && !state.operation}>
              <Button disabled={state.busy} onClick={() => void operate("inspect")}>
                {language.t("sessionGraph.checkOperation")}
              </Button>
            </Show>
            <Button
              variant="primary"
              disabled={
                state.busy ||
                !!requests.running[journalKey] ||
                !!state.unscopedRequest ||
                !!pendingForkID() ||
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
        </Show>
      </div>
    </Dialog>
  )
}
