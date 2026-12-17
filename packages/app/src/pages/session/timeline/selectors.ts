export const activeTimelineSelector =
  '[data-slot="timeline-keepalive-slot"][data-slot-active="true"] [data-component="message-timeline"]'

export const activeTimelineViewportSelector = `${activeTimelineSelector} > [data-component="scroll-view"] > [data-slot="scroll-view-viewport"]`
