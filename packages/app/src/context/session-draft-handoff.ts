import { base64Encode } from "@opencode-ai/core/util/encode"
import type { SessionBarDraft, SessionBarTab } from "./layout"
import type { useSessionTabs } from "./session-tabs"

/**
 * Open the created session and, when its draft is on screen, navigate there.
 * The session-tabs coordinator owns the promotion until the route commits,
 * including moving the draft's file tabs to the session.
 */
export function handoffCreatedSession(input: {
  tab: SessionBarTab
  draft?: SessionBarDraft
  active: boolean
  tabs: Pick<ReturnType<typeof useSessionTabs>, "promoteDraft" | "ensureOpen">
  navigate: (href: string) => void
  onCommit?: () => void
}) {
  const { tab, draft, active } = input
  if (draft) input.tabs.promoteDraft(tab, draft, active ? input.onCommit : undefined)
  else input.tabs.ensureOpen(tab)
  if (active) input.navigate(`/${base64Encode(tab.directory)}/session/${tab.id}`)
}
