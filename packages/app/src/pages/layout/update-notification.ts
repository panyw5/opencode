import { createSignal, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import type { Platform, UpdaterState } from "@/context/platform"

const SEEN_VERSION_STORAGE_KEY = "opencode.updater.seenVersion"

function readSeenVersion(): string | undefined {
  if (typeof localStorage === "undefined") return undefined
  try {
    const value = localStorage.getItem(SEEN_VERSION_STORAGE_KEY)?.trim()
    return value || undefined
  } catch {
    return undefined
  }
}

const [seenVersion, setSeenVersion] = createSignal<string | undefined>(readSeenVersion())
const [latestVersion, setLatestVersion] = createSignal<string | undefined>(undefined)

export function markUpdateVersionSeen(version: string | undefined) {
  const normalized = version?.trim()
  if (!normalized) return
  setSeenVersion(normalized)
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(SEEN_VERSION_STORAGE_KEY, normalized)
    } catch {
      // Ignore storage write errors
    }
  }
  console.debug(`[update-notification] marked version seen version=${normalized}`)
}

export function markCurrentUpdateSeen() {
  markUpdateVersionSeen(latestVersion())
}

export function resetSeenUpdateVersion() {
  setSeenVersion(undefined)
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(SEEN_VERSION_STORAGE_KEY)
    } catch {
      // Ignore storage errors
    }
  }
}

export function createUpdateNotification(platform: Pick<Platform, "getUpdaterState" | "onUpdaterStateChanged">) {
  const [store, setStore] = createStore<{ version: string | undefined }>({ version: undefined })

  onMount(() => {
    if (!platform.getUpdaterState || !platform.onUpdaterStateChanged) return
    let received = false
    let disposed = false
    let status: UpdaterState["status"] | undefined
    const apply = (state: UpdaterState) => {
      if (disposed) return
      if (
        state.status === "available" ||
        state.status === "downloading" ||
        state.status === "paused" ||
        state.status === "ready" ||
        state.status === "installing"
      ) {
        const version = state.version.trim()
        setStore("version", version || undefined)
        setLatestVersion(version || undefined)
      }
      if (state.status === "disabled" || state.status === "idle" || state.status === "up-to-date") {
        setStore("version", undefined)
        setLatestVersion(undefined)
      }
      // Checking or a failed transfer does not invalidate an already known update.
      if (status === state.status) return
      status = state.status
      console.debug(
        `[update-notification] state status=${status} version=${store.version ?? "none"} seen=${seenVersion() ?? "none"}`,
      )
    }
    console.debug("[update-notification] subscribing and reading initial state")
    const getPreviewState = () => {
      if (!import.meta.env.DEV || typeof window === "undefined") return undefined
      return (window as Window & { __OPENCODE_PREVIEW_UPDATER_STATE__?: UpdaterState }).__OPENCODE_PREVIEW_UPDATER_STATE__
    }

    const unsubscribe = platform.onUpdaterStateChanged((state) => {
      received = true
      if (getPreviewState()) return
      apply(state)
    })
    void platform
      .getUpdaterState()
      .then((state) => {
        if (!received && !getPreviewState()) apply(state)
      })
      .catch((error) => {
        console.error(`[update-notification] state read failed message=${String(error)}`)
      })

    let removePreview: (() => void) | undefined
    if (import.meta.env.DEV && typeof window !== "undefined") {
      const initialPreview = getPreviewState()
      if (initialPreview) {
        received = true
        apply(initialPreview)
      }
      const onPreview = (event: Event) => {
        const detail = (event as CustomEvent<UpdaterState | undefined>).detail
        if (detail) apply(detail)
      }
      window.addEventListener("opencode:preview-updater-state", onPreview)
      removePreview = () => window.removeEventListener("opencode:preview-updater-state", onPreview)
    }

    onCleanup(() => {
      disposed = true
      removePreview?.()
      unsubscribe()
      console.debug("[update-notification] unsubscribed")
    })
  })

  return () => Boolean(store.version && store.version !== seenVersion())
}
