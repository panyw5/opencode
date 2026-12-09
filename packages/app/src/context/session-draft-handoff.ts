import { base64Encode } from "@opencode-ai/core/util/encode"
import type { useLayout, SessionBarDraft, SessionBarTab } from "./layout"
import type { useSessionTabs } from "./session-tabs"

export const HANDOFF_MAX = 8

export type TabHandoffEntry = {
  dir: string
  id: string
  at: number
  draftID: string
  draftDir?: string
}

/** Same draftID overwrites the older entry; drops oldest beyond capacity. Latest is at the end. */
export function putHandoff(list: readonly TabHandoffEntry[], entry: TabHandoffEntry, max = HANDOFF_MAX) {
  return [...list.filter((item) => item.draftID !== entry.draftID), entry].slice(-max)
}

/** Returns the latest matching entry (or the latest entry when match is omitted). */
export function findHandoff(list: readonly TabHandoffEntry[], match?: (entry: TabHandoffEntry) => boolean) {
  for (let i = list.length - 1; i >= 0; i--) if (!match || match(list[i]!)) return list[i]
  return undefined
}

/** Drops matching entries, or clears all when match is omitted. */
export function dropHandoff(list: readonly TabHandoffEntry[], match?: (entry: TabHandoffEntry) => boolean) {
  return match ? list.filter((item) => !match(item)) : []
}

export function handoffCreatedSession(input: {
  tab: SessionBarTab
  draft?: SessionBarDraft
  active: boolean
  tabs: Pick<ReturnType<typeof useSessionTabs>, "promoteDraft" | "ensureOpen">
  handoff: Pick<ReturnType<typeof useLayout>["handoff"], "setTabs">
  navigate: (href: string) => void
  onCommit?: () => void
}) {
  const { tab, draft, active } = input
  const directory = base64Encode(tab.directory)
  if (draft) {
    if (active) input.handoff.setTabs(directory, tab.id, draft.id, base64Encode(draft.directory))
    input.tabs.promoteDraft(tab, draft, active ? input.onCommit : undefined)
  } else {
    input.tabs.ensureOpen(tab)
  }
  if (active) input.navigate(`/${directory}/session/${tab.id}`)
}
