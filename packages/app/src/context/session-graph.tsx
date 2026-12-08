import { createContext, createEffect, onCleanup, untrack, useContext, type ParentProps } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { useGlobalSDK } from "./global-sdk"
import { createSessionGraphCache, type GraphQuery, type GraphState } from "./session-graph-cache"
import type { DomainId } from "@/pages/layout/extra-agents"

type GraphInput = Omit<GraphQuery, "server" | "domain"> & { domain: DomainId }
type Value = {
  watch(input: GraphInput): { state: GraphState; refresh(): Promise<void>; next(): Promise<void> }
}
const Context = createContext<Value>()

export function SessionGraphProvider(props: ParentProps) {
  const sdk = useGlobalSDK()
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
