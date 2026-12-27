import { Show, createContext, createSignal, onCleanup, useContext, type ParentProps } from "solid-js"
import { Portal } from "solid-js/web"
import { createStore } from "solid-js/store"
import { Spinner } from "@opencode-ai/ui/spinner"
import { forkDraftKey, legacyForkDraftKey } from "@/components/session-graph/fork-draft"
import "@/components/session-graph/session-graph.css"
import { useGlobalSDK } from "./global-sdk"
import { domainFromDirectory } from "@/pages/layout/extra-agents"
import { Persist, persisted } from "@/utils/persist"
import type { Prompt } from "./prompt"

const OVERLAY_SHOW_DELAY_MS = 120
const OVERLAY_HIDE_DURATION_MS = 180

function prefersReducedMotion() {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
}

type Value = {
  pendingDraft(directory: string, sessionID: string): Prompt | undefined
  draft(directory: string, sessionID: string, value?: Prompt): Promise<void>
  setForking(label?: string): void
}
const Context = createContext<Value>()

export function SessionGraphProvider(props: ParentProps) {
  const sdk = useGlobalSDK()
  const [forkingMounted, setForkingMounted] = createSignal(false)
  const [forkingVisible, setForkingVisible] = createSignal(false)
  const [forkingLabel, setForkingLabel] = createSignal("")
  let showTimer: ReturnType<typeof setTimeout> | undefined
  let hideTimer: ReturnType<typeof setTimeout> | undefined
  const clearTimers = () => {
    if (showTimer !== undefined) {
      clearTimeout(showTimer)
      showTimer = undefined
    }
    if (hideTimer !== undefined) {
      clearTimeout(hideTimer)
      hideTimer = undefined
    }
  }
  onCleanup(clearTimers)
  const [drafts, setDrafts, , draftsReady] = persisted(
    Persist.global("session.fork.drafts.v1"),
    createStore({ entries: {} as Record<string, Prompt> }),
  )
  const keys = (directory: string, sessionID: string) => {
    const domain = domainFromDirectory(directory)
    return {
      stable: forkDraftKey(domain, directory, sessionID),
      legacy: legacyForkDraftKey(sdk.forDomain(domain).url, domain, directory, sessionID),
    }
  }
  const value: Value = {
    pendingDraft(directory, sessionID) {
      const { stable, legacy } = keys(directory, sessionID)
      const hit = drafts.entries[stable] ?? drafts.entries[legacy]
      if (hit) {
        console.debug(
          `[session-graph] pending draft hit session=${sessionID} source=${drafts.entries[stable] ? "stable" : "legacy"} parts=${hit.length}`,
        )
      }
      return hit
    },
    async draft(directory, sessionID, value) {
      await draftsReady.promise
      const { stable, legacy } = keys(directory, sessionID)
      if (value) {
        console.debug(`[session-graph] saving fork draft session=${sessionID} parts=${value.length}`)
        setDrafts("entries", stable, value)
        if (drafts.entries[legacy]) setDrafts("entries", legacy, undefined!)
        return
      }
      console.debug(`[session-graph] clearing fork draft session=${sessionID}`)
      if (drafts.entries[stable]) setDrafts("entries", stable, undefined!)
      if (drafts.entries[legacy]) setDrafts("entries", legacy, undefined!)
    },
    setForking(label) {
      clearTimers()
      if (label) {
        setForkingLabel(label)
        setForkingMounted(true)
        showTimer = setTimeout(() => {
          showTimer = undefined
          setForkingVisible(true)
        }, OVERLAY_SHOW_DELAY_MS)
        return
      }
      if (!forkingVisible() || prefersReducedMotion()) {
        setForkingVisible(false)
        setForkingMounted(false)
        return
      }
      setForkingVisible(false)
      hideTimer = setTimeout(() => {
        hideTimer = undefined
        setForkingMounted(false)
      }, OVERLAY_HIDE_DURATION_MS)
    },
  }
  return (
    <Context.Provider value={value}>
      {props.children}
      <Show when={forkingMounted()}>
        <Portal>
          <div
            data-component="fork-loading-overlay"
            data-visible={forkingVisible() ? "true" : "false"}
            role="status"
            aria-live="polite"
            aria-busy="true"
            class="fork-loading-overlay"
            onPointerDown={(e) => {
              e.preventDefault()
              e.stopPropagation()
            }}
            onClick={(e) => {
              e.preventDefault()
              e.stopPropagation()
            }}
          >
            <div class="fork-loading-card">
              <Spinner class="size-4 shrink-0" />
              <span>{forkingLabel()}</span>
            </div>
          </div>
        </Portal>
      </Show>
    </Context.Provider>
  )
}

export function useSessionGraph() {
  const value = useContext(Context)
  if (!value) throw new Error("useSessionGraph must be used within SessionGraphProvider")
  return value
}
