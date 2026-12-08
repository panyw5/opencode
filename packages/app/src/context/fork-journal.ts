import type { Accessor } from "solid-js"
import type { SetStoreFunction, Store } from "solid-js/store"
import type { FrozenForkRequest } from "@/components/session-graph/fork-state"

export type ForkJournalState = { entries: Record<string, { request: FrozenForkRequest; forkID?: string }> }

// One provider owns the persisted store. Late continuations may only mutate
// their own request, never replace a dialog's captured entries snapshot.
export function createForkJournal(
  state: Store<ForkJournalState>,
  set: SetStoreFunction<ForkJournalState>,
  ready: Accessor<boolean>,
) {
  return {
    state,
    ready,
    begin(key: string, request: FrozenForkRequest) {
      if (!ready() || state.entries[key]) return false
      set("entries", key, { request })
      return true
    },
    inspected(key: string, requestID: string, forkID: string) {
      if (state.entries[key]?.request.requestID === requestID) set("entries", key, "forkID", forkID)
    },
    forget(key: string, requestID: string | undefined) {
      if (requestID && state.entries[key]?.request.requestID === requestID) set("entries", key, undefined!)
    },
  }
}
