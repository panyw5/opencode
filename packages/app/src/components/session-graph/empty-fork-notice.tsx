import { Show, createEffect, createSignal, onCleanup } from "solid-js"
import type { SessionGraphEdge, SessionGraphNode } from "@opencode-ai/sdk/v2/client"
import { Button } from "@opencode-ai/ui/button"
import { Icon } from "@opencode-ai/ui/icon"
import { showToast } from "@opencode-ai/ui/toast"
import { useGlobalSDK } from "@/context/global-sdk"
import { useLanguage } from "@/context/language"
import type { Prompt } from "@/context/prompt"
import { domainFromDirectory } from "@/pages/layout/extra-agents"
import { extractPromptFromParts } from "@/utils/prompt"
import { isBeforeFirstMessageFork, loadForkDraftParts } from "./fork-draft"

type EmptyForkInfo = {
  edge: SessionGraphEdge
  source?: SessionGraphNode
}

export function EmptyForkNotice(props: {
  sessionID: string
  directory: string
  projectID?: string
  workspaceID?: string
  onRestorePrompt?: (parts: Prompt) => void
  onOpenSource?: (input: { directory: string; sessionID: string; title?: string }) => void
}) {
  const sdk = useGlobalSDK()
  const language = useLanguage()
  const [forkInfo, setForkInfo] = createSignal<EmptyForkInfo>()
  const [restoring, setRestoring] = createSignal(false)

  createEffect(() => {
    const sessionID = props.sessionID
    const directory = props.directory
    const projectID = props.projectID
    const workspace = props.workspaceID
    setForkInfo(undefined)
    if (!sessionID || !directory) return

    const controller = new AbortController()
    onCleanup(() => controller.abort())

    const client = sdk.forDomain(domainFromDirectory(directory)).client
    console.debug(`[session-graph] inspecting empty session for fork metadata session=${sessionID}`)
    void client.session
      .graph(
        {
          directory,
          workspace,
          projectID,
          scope: "project",
          focus: sessionID,
          relationTypes: "fork",
          direction: "both",
          depth: "1",
          limit: "20",
        },
        { signal: controller.signal },
      )
      .then(({ data }) => {
        if (controller.signal.aborted || !data) return
        const edges = [...data.edges, ...data.ancestorEdges]
        const edge = edges.find((item) => item.type === "fork" && item.target === sessionID)
        if (!edge) {
          console.debug(`[session-graph] empty session has no incoming fork edge session=${sessionID}`)
          return
        }
        const source = data.nodes.find((node) => node.id === edge.source)
        console.debug(
          `[session-graph] empty fork detected session=${sessionID} source=${edge.source} anchor=${edge.anchor?.kind ?? "none"} count=${String(edge.resolvedAnchor?.count ?? "unknown")}`,
        )
        setForkInfo({ edge, source })
      })
      .catch((error) => {
        if (controller.signal.aborted) return
        console.debug(`[session-graph] empty fork inspection failed session=${sessionID}`, error)
      })
  })

  const restorePrompt = async () => {
    const current = forkInfo()
    if (!current || restoring()) return
    const anchor = current.edge.anchor
    if (anchor?.kind !== "message" || anchor.side !== "before") return

    const sourceDirectory = current.source?.directory ?? props.directory
    const client = sdk.forDomain(domainFromDirectory(sourceDirectory)).client
    setRestoring(true)
    try {
      const parts = await loadForkDraftParts({
        client,
        scope: {
          directory: sourceDirectory,
          workspace: current.source?.workspaceID ?? props.workspaceID,
          projectID: current.source?.projectID ?? props.projectID,
        },
        sourceSessionID: current.edge.source,
        anchor,
        unavailableMessage: language.t("sessionGraph.anchorUnavailable"),
      })
      const prompt = extractPromptFromParts(parts, {
        directory: props.directory,
        attachmentName: language.t("common.attachment"),
      })
      console.debug(
        `[session-graph] restored original prompt into empty fork session=${props.sessionID} source=${current.edge.source} parts=${prompt.length}`,
      )
      props.onRestorePrompt?.(prompt)
    } catch (error) {
      console.debug(`[session-graph] restore prompt failed session=${props.sessionID}`, error)
      showToast({ title: language.t("sessionGraph.anchorUnavailable") })
    } finally {
      setRestoring(false)
    }
  }

  const openSource = () => {
    const current = forkInfo()
    if (!current) return
    const directory = current.source?.directory ?? props.directory
    console.debug(`[session-graph] opening source session=${current.edge.source} from empty fork=${props.sessionID}`)
    props.onOpenSource?.({
      directory,
      sessionID: current.edge.source,
      title: current.source?.title,
    })
  }

  return (
    <Show when={forkInfo()}>
      {(current) => {
        const beforeFirst = () => isBeforeFirstMessageFork(current().edge)
        const canRestore = () => beforeFirst() && !!props.onRestorePrompt
        const canOpenSource = () => current().source?.openable !== false && !!props.onOpenSource
        return (
          <div
            data-slot="empty-fork-notice"
            data-session-id={props.sessionID}
            class="pointer-events-none absolute inset-0 z-10 flex items-center justify-center px-6 pb-24"
          >
            <div class="pointer-events-auto flex max-w-md flex-col items-center gap-4 rounded-xl border border-border-weak-base bg-surface-raised-base/90 px-6 py-5 text-center shadow-sm backdrop-blur-sm">
              <div class="flex size-10 items-center justify-center rounded-full border border-border-weak-base bg-surface-base text-icon-weak">
                <Icon name="fork" size="normal" />
              </div>
              <div class="flex flex-col gap-1.5">
                <div class="text-14-medium text-text-strong">{language.t("sessionGraph.emptyBranch.title")}</div>
                <p class="text-13-regular leading-relaxed text-text-weak">
                  {beforeFirst()
                    ? language.t("sessionGraph.emptyBranch.beforeFirstMessage")
                    : language.t("sessionGraph.emptyBranch.generic")}
                </p>
                <Show when={current().source?.title}>
                  {(title) => (
                    <div class="mt-1 truncate text-12-regular text-text-weaker" title={title()}>
                      {title()}
                    </div>
                  )}
                </Show>
              </div>
              <Show when={canRestore() || canOpenSource()}>
                <div class="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <Show when={canRestore()}>
                    <Button
                      size="small"
                      variant="primary"
                      disabled={restoring()}
                      onClick={() => void restorePrompt()}
                    >
                      {language.t("sessionGraph.emptyBranch.restorePrompt")}
                    </Button>
                  </Show>
                  <Show when={canOpenSource()}>
                    <Button size="small" variant="secondary" onClick={openSource}>
                      <span>{language.t("sessionGraph.emptyBranch.openSource")}</span>
                      <Icon name="arrow-right" size="small" />
                    </Button>
                  </Show>
                </div>
              </Show>
            </div>
          </div>
        )
      }}
    </Show>
  )
}
