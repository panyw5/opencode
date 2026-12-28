export function createUpdaterSubscriptions() {
  const subscriptions = new Map<number, Map<string, () => void>>()

  const remove = (winId: number, subId?: string) => {
    const windowSubs = subscriptions.get(winId)
    if (!windowSubs) return
    if (subId === undefined) {
      windowSubs.forEach((unsubscribe) => unsubscribe())
      subscriptions.delete(winId)
      return
    }
    windowSubs.get(subId)?.()
    windowSubs.delete(subId)
    if (windowSubs.size === 0) subscriptions.delete(winId)
  }

  return {
    set(winId: number, subId: string, unsubscribe: () => void) {
      remove(winId, subId)
      let windowSubs = subscriptions.get(winId)
      if (!windowSubs) {
        windowSubs = new Map()
        subscriptions.set(winId, windowSubs)
      }
      windowSubs.set(subId, unsubscribe)
    },
    delete: remove,
    clear() {
      subscriptions.forEach((windowSubs) => {
        windowSubs.forEach((unsubscribe) => unsubscribe())
      })
      subscriptions.clear()
    },
  }
}
