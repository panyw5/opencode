import { createRoot, getOwner, onCleanup } from "solid-js"

export type SessionAddress = {
  server: string
  local?: boolean
  workspace: string
  kind: "session" | "draft" | "workspace"
  id?: string
}

export function sessionAddressKey(address: SessionAddress) {
  return JSON.stringify([address.server, address.workspace, address.kind, address.id])
}

// Pin the active view and in-flight work independently. Evicting a timeline
// does not change the destination of a write, or dispose its draft mid-flight.
export function createSessionRegistry<T>(
  capacity: number,
  create: (address: SessionAddress, retain: () => VoidFunction) => T,
  settle?: (value: T) => Promise<void>,
) {
  const parent = getOwner()
  let disposed = false
  const entries = new Map<string, { value: T; dispose(): void; pins: number; settling?: boolean; visits: number }>()
  function prune() {
    for (const [key, entry] of entries) {
      if (entries.size <= capacity) return
      if (entry.pins || entry.settling) continue
      const visits = entry.visits
      const evict = () => {
        if (entries.size <= capacity || entry.pins || visits !== entry.visits || entries.get(key) !== entry) return
        entries.delete(key)
        entry.dispose()
      }
      if (!settle) evict()
      else {
        entry.settling = true
        void settle(entry.value)
          .then(evict, () => console.warn("[session-runtime] eviction deferred: storage failed"))
          .finally(() => {
            entry.settling = false
          })
        return
      }
    }
  }
  onCleanup(() => {
    disposed = true
    for (const entry of entries.values()) entry.dispose()
    entries.clear()
  })
  return function acquire(address: SessionAddress) {
    if (disposed) throw new Error("Session registry disposed")
    const key = sessionAddressKey(address)
    const retain = () => {
      if (entries.get(key) !== entry) throw new Error("Session released")
      entry.pins++
      entry.visits++
      let released = false
      return () => {
        if (released) return
        released = true
        entry.pins--
        prune()
      }
    }
    const entry = entries.get(key) ?? createRoot((dispose) => ({
      value: create(address, retain), dispose, pins: 0, visits: 0,
    }), parent)
    entries.delete(key)
    entries.set(key, entry)
    const release = retain()
    prune()
    return { value: entry.value, release }
  }
}
