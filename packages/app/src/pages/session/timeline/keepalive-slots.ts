export const TIMELINE_KEEPALIVE_LIMIT = 5

export type TimelineSlot = { key: string; sessionID: string }

type SlotEntry = { slot: TimelineSlot; used: number }

export type TimelineSlots = { entries: SlotEntry[]; revision: number; activeKey?: string }

export const emptyTimelineSlots: TimelineSlots = { entries: [], revision: 0 }

export function updateTimelineSlots(
  previous: TimelineSlots,
  input: {
    active?: TimelineSlot
    enabled: boolean
    open: ReadonlySet<string>
    busy: (id: string) => boolean
  },
): TimelineSlots {
  const key = input.active?.key
  const switched = key !== previous.activeKey
  const revision = previous.revision + Number(switched)
  const entries = previous.entries.filter(
    ({ slot }) => slot.key === key || (input.enabled && input.open.has(slot.sessionID)),
  )
  if (input.active && switched) {
    const index = entries.findIndex(({ slot }) => slot.key === key)
    if (index < 0) entries.push({ slot: input.active, used: revision })
    else entries[index] = { slot: entries[index].slot, used: revision }
  }
  if (entries.length > TIMELINE_KEEPALIVE_LIMIT) {
    const candidates = entries
      .filter(({ slot }) => slot.key !== key)
      .map((entry) => ({ entry, busy: Number(input.busy(entry.slot.sessionID)) }))
      .sort((a, b) => a.busy - b.busy || a.entry.used - b.entry.used)
    const removed = new Set(candidates.slice(0, entries.length - TIMELINE_KEEPALIVE_LIMIT).map(({ entry }) => entry))
    return { entries: entries.filter((entry) => !removed.has(entry)), revision, activeKey: key }
  }
  if (!switched && entries.length === previous.entries.length) return previous
  return { entries, revision, activeKey: key }
}
