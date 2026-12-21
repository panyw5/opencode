import { createContext, useContext, type ParentProps } from "solid-js"
import { createStore } from "solid-js/store"
import { forkDraftKey, legacyForkDraftKey } from "@/components/session-graph/fork-draft"
import { useGlobalSDK } from "./global-sdk"
import { domainFromDirectory } from "@/pages/layout/extra-agents"
import { Persist, persisted } from "@/utils/persist"
import { createForkJournal, type ForkJournalState } from "./fork-journal"
import type { Prompt } from "./prompt"

type Value = {
  journal: ReturnType<typeof createForkJournal>
  pendingDraft(directory: string, sessionID: string): Prompt | undefined
  draft(directory: string, sessionID: string, value?: Prompt): Promise<void>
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
  const keys = (directory: string, sessionID: string) => {
    const domain = domainFromDirectory(directory)
    return {
      stable: forkDraftKey(domain, directory, sessionID),
      legacy: legacyForkDraftKey(sdk.forDomain(domain).url, domain, directory, sessionID),
    }
  }
  const value: Value = {
    journal: createForkJournal(journal, setJournal, journalReady),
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
  }
  return <Context.Provider value={value}>{props.children}</Context.Provider>
}

export function useSessionGraph() {
  const value = useContext(Context)
  if (!value) throw new Error("useSessionGraph must be used within SessionGraphProvider")
  return value
}
