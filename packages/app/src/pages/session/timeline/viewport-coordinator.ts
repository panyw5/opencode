import type { MessageNavigationToken as Token } from "../message-navigation"
import { createLiveBottomFollow } from "./live-bottom"

type Viewport = Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">
type Change = "range" | "stream" | "layout"

// A navigation generation owns both its measurement microtask and its animation.
// Read ownership from navigation at commit time, never from a second follow flag.
export function createViewportCoordinator<T extends Viewport>(options: {
  root: () => T | undefined
  token: () => Token
  following: () => boolean
  settled: () => boolean
  commit: (root: T, token: Token) => void
  write: (root: T, top: number, token: Token) => void
  log?: (message: string) => void
  request?: (callback: FrameRequestCallback) => number
  cancel?: (id: number) => void
}) {
  let current: ReturnType<typeof bind> | undefined
  function bind(root: T, token: Token) {
    let pending: Change | undefined
    const valid = () => {
      const now = options.token()
      return (
        current === scope &&
        root === options.root() &&
        token.sessionKey === now.sessionKey &&
        token.generation === now.generation
      )
    }
    const enabled = () => valid() && options.following()
    const follow = createLiveBottomFollow({
      root: () => root,
      enabled,
      write: (node, top) => options.write(node, top, token),
      request: options.request,
      cancel: options.cancel,
      log: options.log,
    })
    const flush = () => {
      const change = pending
      pending = undefined
      if (!change || !valid()) return
      // Commit the virtual extent and any reading/navigation anchor first.
      options.commit(root, token)
      if (!enabled()) return
      if (change !== "layout" && options.settled() && (change === "stream" || follow.active())) {
        follow.follow()
        return
      }
      follow.cancel("layout")
      const bottom = root.scrollHeight - root.clientHeight
      if (Math.abs(bottom - root.scrollTop) <= 0.5) return
      options.log?.(`snap reason=${change} gap=${bottom - root.scrollTop}`)
      options.write(root, bottom, token)
    }
    const scope = {
      valid,
      cancel: follow.cancel,
      schedule(change: Change) {
        if (!pending) queueMicrotask(flush)
        // A layout repair wins over simultaneous text growth. Range notifications
        // from the virtualizer must never interrupt an existing animation.
        if (!pending || change === "layout" || pending === "range") pending = change
      },
    }
    return scope
  }
  function reset() {
    current?.cancel("unbind")
    current = undefined
  }
  return {
    reset,
    activate() {
      if (current?.valid()) return
      reset()
      const root = options.root()
      if (!root) return
      current = bind(root, options.token())
      current.schedule("layout")
    },
    schedule: (change: Change) => current?.schedule(change),
    measure(previous: number | undefined, next: number, streaming: boolean) {
      if (previous === next) return
      current?.schedule(streaming && previous !== undefined && next > previous ? "stream" : "layout")
    },
  }
}
