export const TIMELINE_KEEPALIVE_LIMIT = 5

export type TimelineSlot = { key: string; directory: string; sessionID: string }

type SlotEntry = { slot: TimelineSlot; used: number }

export type TimelineSlots = { entries: SlotEntry[]; revision: number; activeKey?: string }

export const emptyTimelineSlots: TimelineSlots = { entries: [], revision: 0 }

// Presentation may lead navigation by one paint. A request alone never
// creates a slot, owns input, or promotes a tab in the LRU.
export function previewTimeline(
  state: TimelineSlots,
  target: { directory: string; id: string } | undefined,
  mounted: TimelineSlot | undefined,
) {
  if (!target || !mounted || target.directory !== mounted.directory || target.id !== mounted.sessionID) return
  const source = state.entries.find(({ slot }) => slot.key === state.activeKey)?.slot
  if (!source || source.directory === target.directory || source.sessionID === target.id) return
  if (state.entries.some(({ slot }) => slot === mounted)) return mounted
}

export function updateTimelineSlots(
  previous: TimelineSlots,
  input: {
    active?: TimelineSlot
    enabled: boolean
    open: ReadonlySet<string>
  },
): TimelineSlots {
  const key = input.active?.key
  const switched = key !== previous.activeKey
  const revision = previous.revision + Number(switched)
  const entries = previous.entries.filter(
    ({ slot }) =>
      slot.key === key ||
      (input.enabled && input.open.has(slot.sessionID) && slot.sessionID !== input.active?.sessionID),
  )
  if (input.active && switched) {
    const index = entries.findIndex(({ slot }) => slot.key === key)
    if (index < 0) entries.push({ slot: input.active, used: revision })
    else entries[index] = { slot: entries[index].slot, used: revision }
  }
  if (entries.length > TIMELINE_KEEPALIVE_LIMIT) {
    const candidates = entries.filter(({ slot }) => slot.key !== key).sort((a, b) => a.used - b.used)
    const removed = new Set(candidates.slice(0, entries.length - TIMELINE_KEEPALIVE_LIMIT))
    return { entries: entries.filter((entry) => !removed.has(entry)), revision, activeKey: key }
  }
  if (!switched && entries.length === previous.entries.length) return previous
  return { entries, revision, activeKey: key }
}
