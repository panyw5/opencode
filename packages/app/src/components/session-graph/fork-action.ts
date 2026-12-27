import { base64Encode } from "@opencode-ai/core/util/encode"
import { forksOnFirstInput } from "@opencode-ai/util/cli-capabilities"
import { showToast } from "@opencode-ai/ui/toast"
import type { useDialog } from "@opencode-ai/ui/context/dialog"
import type { useNavigate } from "@solidjs/router"
import type { useGlobalSDK } from "@/context/global-sdk"
import type { useLanguage } from "@/context/language"
import type { useLayout } from "@/context/layout"
import type { useSessionGraph } from "@/context/session-graph"
import { domainFromDirectory } from "@/pages/layout/extra-agents"
import { extractPromptFromParts } from "@/utils/prompt"
import { loadForkDraftParts } from "./fork-draft"
import { forkFailure, nativeFork, type ForkAnchor } from "./fork-state"

const inFlight = new Set<string>()

export type DirectForkInput = {
  globalSDK: ReturnType<typeof useGlobalSDK>
  layout: ReturnType<typeof useLayout>
  navigate: ReturnType<typeof useNavigate>
  language: ReturnType<typeof useLanguage>
  graph: ReturnType<typeof useSessionGraph>
  dialog?: ReturnType<typeof useDialog>
  sessionID: string
  directory?: string
  workspace?: string
  anchor: ForkAnchor
}

export async function forkAndOpenSession(input: DirectForkInput) {
  if (inFlight.has(input.sessionID)) {
    console.debug(`[session-graph] direct-fork ignored duplicate session=${input.sessionID}`)
    return
  }
  inFlight.add(input.sessionID)
  input.graph.setForking(input.language.t("sessionGraph.forkSending"))
  const anchorTag = input.anchor.kind === "message" ? `${input.anchor.side}:${input.anchor.messageID}` : input.anchor.basis
  console.debug(`[session-graph] direct-fork start session=${input.sessionID} anchor=${anchorTag}`)
  try {
    const initialClient = input.directory
      ? input.globalSDK.forDomain(domainFromDirectory(input.directory)).createClient({
          directory: input.directory,
          throwOnError: true,
        })
      : input.globalSDK.client
    const sourceResult = await initialClient.session.get({
      ...(input.directory ? { directory: input.directory } : {}),
      ...(input.workspace ? { workspace: input.workspace } : {}),
      sessionID: input.sessionID,
    })
    const source = sourceResult.data
    if (!source?.directory) throw new Error(input.language.t("sessionGraph.fork.failed"))

    const scope = { directory: source.directory, workspace: source.workspaceID }
    const client = input.globalSDK.forDomain(domainFromDirectory(source.directory)).createClient({
      directory: source.directory,
      throwOnError: true,
    })
    const { strategy, target } = nativeFork(source.channel)
    const requestID = crypto.randomUUID()
    console.debug(
      `[session-graph] direct-fork preview session=${source.id} strategy=${strategy} workspace=${scope.workspace ?? "local"}`,
    )
    const preview = await client.session.forkPreview({
      ...scope,
      sessionID: source.id,
      requestID,
      strategy,
      anchor: input.anchor,
      target,
    })
    if (!preview.data?.snapshot) throw new Error(input.language.t("sessionGraph.fork.failed"))

    console.debug(`[session-graph] direct-fork create session=${source.id} request=${requestID}`)
    const result = await client.session.fork({
      ...scope,
      sessionID: source.id,
      requestID,
      strategy,
      anchor: input.anchor,
      target,
      expectedSnapshot: preview.data.snapshot,
    })
    const created = result.data
    if (!created?.id || !created.directory) throw new Error(input.language.t("sessionGraph.fork.failed"))
    if (created.fork && created.fork.status !== "ready") {
      throw new Error(`${input.language.t("sessionGraph.fork.failed")} (${created.fork.status}: ${created.fork.phase})`)
    }

    if (
      created.channel?.kind === "cli" &&
      source.channel?.kind === "cli" &&
      source.channel.mode &&
      source.channel.mode !== "restricted"
    ) {
      showToast({ title: input.language.t("sessionGraph.cliRestrictedFork") })
    }
    if (
      input.anchor.kind === "end" &&
      strategy === "cli-native" &&
      forksOnFirstInput(created.channel?.advisor) &&
      !created.channel?.cliSessionID
    ) {
      showToast({ title: input.language.t("sessionGraph.deferredFork") })
    }
    if (input.anchor.kind === "message" && input.anchor.side === "before") {
      try {
        const parts = await loadForkDraftParts({
          client,
          scope,
          sourceSessionID: source.id,
          anchor: input.anchor,
          unavailableMessage: input.language.t("sessionGraph.anchorUnavailable"),
        })
        await input.graph.draft(
          created.directory,
          created.id,
          extractPromptFromParts(parts, {
            directory: created.directory,
            attachmentName: input.language.t("common.attachment"),
          }),
        )
      } catch (error) {
        console.debug(`[session-graph] fork draft unavailable source=${source.id}`, error)
        showToast({ title: input.language.t("sessionGraph.anchorUnavailable") })
      }
    }

    input.dialog?.close()
    input.layout.sessionBar.open(created.directory, created.id, created.title, created.parentID)
    input.navigate(`/${base64Encode(created.directory)}/session/${created.id}`)
    console.debug(`[session-graph] direct-fork opened source=${source.id} target=${created.id}`)
    return created
  } catch (error) {
    const detail = forkFailure(error)
    console.warn(`[session-graph] direct-fork failed session=${input.sessionID} code=${detail.code ?? "unknown"}`, error)
    showToast({
      variant: "error",
      title: input.language.t("sessionGraph.fork.failed"),
      description: detail.code ? `${detail.code}: ${detail.message}` : detail.message,
    })
  } finally {
    inFlight.delete(input.sessionID)
    input.graph.setForking(undefined)
  }
}
