import { createSignal, onCleanup } from "solid-js"
import type { SshServerItem, SshServersPlatform, SshServersState } from "./types"

/** Mirrors the main-process SSH controller state for the lifetime of the owner. */
export function createSshServersState(api: SshServersPlatform | undefined) {
  const [state, setState] = createSignal<SshServersState | undefined>(undefined)
  if (!api) return state
  let disposed = false
  void api
    .getState()
    .then((value) => {
      if (!disposed) setState(value)
    })
    .catch((error) => console.warn(`[ssh-state] getState failed error=${String(error)}`))
  const unsubscribe = api.subscribe((event) => setState(event.state))
  onCleanup(() => {
    disposed = true
    unsubscribe()
  })
  return state
}

/**
 * Start (if needed) and resolve once the server reports `ready`.
 * Rejects with the runtime failure message.
 */
export function waitForSshServerReady(api: SshServersPlatform, id: string, timeoutMs = 90_000) {
  return new Promise<SshServerItem>((resolve, reject) => {
    let settled = false
    let started = false
    const finish = (error?: Error, item?: SshServerItem) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unsubscribe()
      if (error) reject(error)
      else resolve(item!)
    }
    const check = (state: SshServersState) => {
      const item = state.servers.find((entry) => entry.config.id === id)
      if (!item) return finish(new Error(`SSH server ${id} not found`))
      console.debug(`[ssh-open] wait id=${id} runtime=${item.runtime.kind} started=${started}`)
      if (item.runtime.kind === "ready") return finish(undefined, item)
      if (item.runtime.kind === "failed" && started) return finish(new Error(item.runtime.message))
      if (item.runtime.kind === "starting") {
        started = true
        return
      }
      if (started) return
      started = true
      console.debug(`[ssh-open] start id=${id}`)
      void api.startServer(id).catch((error) => finish(error instanceof Error ? error : new Error(String(error))))
    }
    const timer = setTimeout(() => finish(new Error(`SSH server ${id} did not become ready`)), timeoutMs)
    const unsubscribe = api.subscribe((event) => check(event.state))
    void api
      .getState()
      .then(check)
      .catch((error) => finish(error instanceof Error ? error : new Error(String(error))))
  })
}
