import { createContext, createEffect, onCleanup, untrack, useContext, type ParentProps } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { useGlobalSDK } from "./global-sdk"
import { createSessionGraphCache, type GraphQuery, type GraphState } from "./session-graph-cache"
import { domainFromDirectory, type DomainId } from "@/pages/layout/extra-agents"
import { Persist, persisted } from "@/utils/persist"
import { createForkJournal, type ForkJournalState } from "./fork-journal"
import type { Prompt } from "./prompt"

type GraphInput = Omit<GraphQuery, "server" | "domain"> & { domain: DomainId }
type Value = {
  journal: ReturnType<typeof createForkJournal>
  pendingDraft(directory: string, sessionID: string): Prompt | undefined
  draft(directory: string, sessionID: string, value?: Prompt): Promise<void>
  watch(input: GraphInput): { state: GraphState; refresh(): Promise<void>; next(): Promise<void> }
}
const Context = createContext<Value>()

export function SessionGraphProvider(props: ParentProps) {
  const sdk = useGlobalSDK()
  const [journal, setJournal, , journalReady] = persisted(
    Persist.global("session.fork.requests.v1"),
    createStore<ForkJournalState>({ entries: {} }),
  )
  const [drafts, setDrafts, , draftsReady] = persisted(
    Persist.global("session.fork.drafts.v1"),
    createStore({ entries: {} as Record<string, Prompt> }),
  )
  const draftKey = (directory: string, sessionID: string) => {
    const domain = domainFromDirectory(directory)
    return JSON.stringify([sdk.forDomain(domain).url, domain, directory, sessionID])
  }
  const cache = createSessionGraphCache({
    async fetch(query, cursor, signal) {
      const runtime = sdk.forDomain(query.domain as DomainId)
      const { server: _, domain: __, depth, limit, ...parameters } = query
      const response = await runtime.client.session.graph(
        { ...parameters, depth: String(depth ?? 2), limit: String(limit ?? 100), cursor },
        { signal, throwOnError: true },
      )
      if (!response.data) throw new Error("Graph response missing")
      return response.data
    },
  })
  const serverKey = (domain: DomainId) => {
    const runtime = sdk.forDomain(domain)
    return `${runtime.url}#${runtime.version}`
  }
  const unsubscribe = sdk.listenAll((event) => {
    cache.event(serverKey(event.domain), event.domain, { ...event.details, directory: event.name })
  })
  onCleanup(() => {
    unsubscribe()
    cache.dispose()
  })
  const value: Value = {
    journal: createForkJournal(journal, setJournal, journalReady),
    pendingDraft(directory, sessionID) {
      return drafts.entries[draftKey(directory, sessionID)]
    },
    async draft(directory, sessionID, value) {
      await draftsReady.promise
      setDrafts("entries", draftKey(directory, sessionID), value!)
    },
    watch(input) {
      let query: GraphQuery = { ...input, server: serverKey(input.domain) }
      const [state, setState] = createStore<GraphState>({ loading: false, stale: true })
      createEffect(() => {
        query = { ...input, server: serverKey(input.domain) }
        const stop = untrack(() =>
          cache.watch(query, (next) => setState(reconcile({ page: undefined, error: undefined, ...next }))),
        )
        onCleanup(stop)
      })
      return { state, refresh: () => cache.refresh(query), next: () => cache.next(query) }
    },
  }
  return <Context.Provider value={value}>{props.children}</Context.Provider>
}

export function useSessionGraph() {
  const value = useContext(Context)
  if (!value) throw new Error("useSessionGraph must be used within SessionGraphProvider")
  return value
}
