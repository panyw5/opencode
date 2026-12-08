import { base64Encode } from "@opencode-ai/core/util/encode"
import type { useLayout, SessionBarDraft, SessionBarTab } from "./layout"
import type { useSessionTabs } from "./session-tabs"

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
