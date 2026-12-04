import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { fixture, pageMessages } from "./session-timeline.fixture"
import { trackPageErrors, expectNoSmokeErrors } from "../utils/errors"
import { mockOpenCodeServer } from "../utils/mock-server"

const forbiddenText = ["Load details", "Show earlier steps"]

type SmokeState = {
  ids: string[]
  visibleIds: string[]
  messageIds: string[]
  visibleMessageIds: string[]
  topVisibleId?: string
  signature: string
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  errorToasts: string[]
  forbiddenText: string[]
}

type ElasticitySample = {
  phase?: string
  offset: number
  top: number
  height: number
  anchor: number
  composer: number
}

type SmokeWindow = Window & {
  __bottomElasticitySamples?: ElasticitySample[]
  __timelineSmokeState?: () => SmokeState
  __timelineSmokeErrorToasts?: string[]
  __timelineSmokeForbiddenText?: string[]
}

test.describe("smoke: session timeline", () => {
  test.setTimeout(240_000)

  test("keeps visible timeline rows paintable after loading", async ({ page }) => {
    await mockOpenCodeServer(page, {
      sessions: fixture.sessions,
      provider: fixture.provider,
      directory: fixture.directory,
      project: fixture.project,
      pageMessages,
    })
    await configureSmokePage(page, fixture.directory)

    await selectHomeProject(page, fixture.project.name)
    await navigateToSession(page, fixture.directory, fixture.targetID, fixture.expected.targetTitle)
    await expectSessionReady(page)
  })

  test("expands patch files rendered from patch-only metadata", async ({ page }) => {
    await mockOpenCodeServer(page, {
      sessions: fixture.sessions,
      provider: fixture.provider,
      directory: fixture.directory,
      project: fixture.project,
      pageMessages,
    })
    await configureSmokePage(page, fixture.directory)

    await selectHomeProject(page, fixture.project.name)
    await navigateToSession(page, fixture.directory, fixture.targetID, fixture.expected.targetTitle)
    await expectSessionReady(page)
    await expectPatchDiffExpandable(page)
  })

  test("jumps to the latest message through the composer toolbar's empty center", async ({ page }) => {
    await mockOpenCodeServer(page, {
      sessions: fixture.sessions.map((session) =>
        session.id === fixture.sourceID ? { ...session, parentID: fixture.targetID } : session,
      ),
      provider: fixture.provider,
      directory: fixture.directory,
      project: fixture.project,
      pageMessages,
    })
    await configureSmokePage(page, fixture.directory)
    await navigateToSession(page, fixture.directory, fixture.targetID, fixture.expected.targetTitle)
    const toolbar = page.locator('[data-component="session-prompt-toolbar"]')
    const childMenu = toolbar.getByTestId("session-child-agent-menu-trigger")
    await expect(childMenu).toBeVisible()
    const overlay = page.locator('[data-component="sidebar-dismiss-overlay"]')
    if (await overlay.isVisible()) await overlay.click({ force: true })

    const scroller = page.locator('[data-component="message-timeline"] [data-slot="scroll-view-viewport"]')
    await expect(scroller.locator("[data-timeline-row]").first()).toBeVisible()
    await expect.poll(() => scroller.evaluate((root) => root.scrollHeight - root.clientHeight)).toBeGreaterThan(100)
    const bottomGap = () => scroller.evaluate((root) => root.scrollHeight - root.clientHeight - root.scrollTop)
    await expect.poll(bottomGap).toBeLessThanOrEqual(1)
    const box = await scroller.boundingBox()
    if (!box) throw new Error("Timeline viewport is not visible")
    await page.mouse.move(box.x + box.width - 24, box.y + box.height / 2)
    await page.mouse.wheel(0, -500)
    await expect.poll(bottomGap).toBeGreaterThan(20)

    const jump = page.getByRole("button", { name: "Jump to latest" })
    await jump.click({ timeout: 10_000 })
    await expect.poll(bottomGap).toBeLessThanOrEqual(1)
    await expect(jump).toHaveCount(0)
    await childMenu.click({ timeout: 10_000 })
    await expect(
      page.getByTestId("session-child-agent-menu-item").filter({ hasText: fixture.expected.sourceTitle }),
    ).toBeVisible()
  })

  for (const reducedMotion of ["no-preference", "reduce"] as const) {
    test(`bottom elasticity respects ${reducedMotion} without moving scroll geometry`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion })
      await mockOpenCodeServer(page, {
        sessions: fixture.sessions,
        provider: fixture.provider,
        directory: fixture.directory,
        project: fixture.project,
        pageMessages,
      })
      await configureSmokePage(page, fixture.directory)
      await navigateToSession(page, fixture.directory, fixture.targetID, fixture.expected.targetTitle)
      await expectSessionReady(page)
      const scroller = page.locator(
        '[data-component="message-timeline"] > [data-component="scroll-view"] > [data-slot="scroll-view-viewport"]',
      )
      await scroller.evaluate((root) => (root.scrollTop = root.scrollHeight))
      await expect
        .poll(() => scroller.evaluate((root) => root.scrollHeight - root.clientHeight - root.scrollTop))
        .toBeLessThanOrEqual(1)
      const overlay = page.locator('[data-component="sidebar-dismiss-overlay"]')
      if (await overlay.isVisible()) await overlay.click({ force: true })
      // Record in-page before sending wheel input so transient pulling frames cannot be missed.
      await scroller.evaluate((root) => {
        const state = window as SmokeWindow
        const content = root.querySelector<HTMLElement>("[data-timeline-virtual-content]")!
        const composer = document.querySelector<HTMLElement>('[data-component="prompt-input"]')!
        const samples: ElasticitySample[] = []
        state.__bottomElasticitySamples = samples
        const start = performance.now()
        const sample = () => {
          const transform = getComputedStyle(root).transform
          samples.push({
            phase: (root as HTMLElement).dataset.bottomElasticity,
            offset: transform === "none" ? 0 : new DOMMatrix(transform).m42,
            top: root.scrollTop,
            height: root.scrollHeight,
            anchor: content.getBoundingClientRect().top - root.getBoundingClientRect().top,
            composer: composer.getBoundingClientRect().top,
          })
          if (performance.now() - start < 1500) requestAnimationFrame(sample)
        }
        sample()
      })
      const box = await scroller.boundingBox()
      if (!box) throw new Error("Timeline viewport is not visible")
      // Use the right gutter rather than a nested code block that may consume the wheel.
      await page.mouse.move(box.x + box.width - 24, box.y + box.height / 2)
      await page.mouse.wheel(0, 160)
      if (reducedMotion === "no-preference") {
        await expect
          .poll(() =>
            page.evaluate(() => (window as SmokeWindow).__bottomElasticitySamples?.some((s) => s.offset < -1)),
          )
          .toBe(true)
        await expect(scroller).not.toHaveAttribute("data-bottom-elasticity")
      } else {
        await expect
          .poll(() => page.evaluate(() => (window as SmokeWindow).__bottomElasticitySamples?.length ?? 0))
          .toBeGreaterThan(30)
      }
      const samples = await page.evaluate(() => (window as SmokeWindow).__bottomElasticitySamples!)
      expect(samples.length).toBeGreaterThan(0)
      if (reducedMotion === "reduce") {
        expect(samples.every((sample) => sample.offset === 0 && !sample.phase)).toBe(true)
      } else {
        expect(samples.some((sample) => sample.phase === "pulling")).toBe(true)
        expect(samples.some((sample) => sample.phase === "settling")).toBe(true)
      }
      for (const sample of samples) {
        expect(sample.offset).toBeGreaterThanOrEqual(-20)
        expect(sample.offset).toBeLessThanOrEqual(0)
        expect(Math.abs(sample.top - samples[0].top)).toBeLessThanOrEqual(1)
        expect(sample.height).toBe(samples[0].height)
        expect(Math.abs(sample.anchor - samples[0].anchor)).toBeLessThanOrEqual(1)
        expect(Math.abs(sample.composer - samples[0].composer)).toBeLessThanOrEqual(1)
      }
    })
  }

  test("renders seeded timeline in order while paging through history", async ({ page }) => {
    const errors = trackPageErrors(page)
    await mockOpenCodeServer(page, {
      sessions: fixture.sessions,
      provider: fixture.provider,
      directory: fixture.directory,
      project: fixture.project,
      pageMessages,
    })
    await configureSmokePage(page, fixture.directory)

    await selectHomeProject(page, fixture.project.name)
    await navigateToSession(page, fixture.directory, fixture.sourceID, fixture.expected.sourceTitle)
    await expectSessionReady(page)
    await navigateToSession(page, fixture.directory, fixture.targetID, fixture.expected.targetTitle)
    await expectSessionReady(page)
    const expectedPartIDs = fixture.expected.targetPartIDs
    const expectedMessageIDs = fixture.expected.targetMessageIDs
    await expectSessionTimelineReady(page, expectedPartIDs, expectedMessageIDs, errors)
    await expectCanScrollToStart(page, expectedPartIDs, expectedMessageIDs, errors)
  })
})

async function expectPatchDiffExpandable(page: Page) {
  const tool = page.locator('[data-component="apply-patch-tool"]').last()
  const scroller = page.locator('[data-slot="scroll-view-viewport"]').first()
  const sidebarOverlay = page.locator('[data-component="sidebar-dismiss-overlay"]')
  if (await sidebarOverlay.isVisible()) await sidebarOverlay.click({ force: true })
  await scroller.hover()
  for (let attempt = 0; attempt < 40 && (await tool.count()) === 0; attempt++) {
    await page.mouse.wheel(0, -600)
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
  }
  await expect(tool).toBeVisible()

  const toolTrigger = tool.locator('[data-slot="collapsible-trigger"]')
  if ((await toolTrigger.getAttribute("aria-expanded")) !== "true") await toolTrigger.click()

  const fileTrigger = tool.locator('[data-slot="accordion-trigger"]').first()
  await fileTrigger.click()
  await expect(fileTrigger).toHaveAttribute("aria-expanded", "true")

  const diff = tool.locator('[data-component="apply-patch-file-diff"] [data-component="file"][data-mode="diff"]')
  await expect(diff).toBeVisible()
  await expect(diff).toContainText("export const value")
}

async function configureSmokePage(page: Page, directory: string) {
  await page.addInitScript(() => {
    localStorage.setItem(
      "settings.v3",
      JSON.stringify({
        general: {
          editToolPartsExpanded: true,
          shellToolPartsExpanded: true,
          showReasoningSummaries: true,
          showSessionProgressBar: true,
        },
      }),
    )
  })

  await page.addInitScript((directory) => {
    localStorage.setItem(
      "opencode.global.dat:server",
      JSON.stringify({
        projects: {
          local: [{ worktree: directory, expanded: true }],
        },
        lastProject: {
          local: directory,
        },
      }),
    )
  }, directory)

  await page.addInitScript(() => {
    const smoke = window as SmokeWindow
    smoke.__timelineSmokeErrorToasts = []
    smoke.__timelineSmokeForbiddenText = []
    const partSelector = "[data-timeline-part-id], [data-timeline-part-ids]"
    const idsOf = (el: HTMLElement) =>
      [el.dataset.timelinePartId, ...(el.dataset.timelinePartIds?.split(",") ?? [])].filter((id): id is string => !!id)

    smoke.__timelineSmokeState = () => {
      const scroller = [...document.querySelectorAll<HTMLElement>('[data-slot="scroll-view-viewport"]')].find((el) =>
        el.querySelector("[data-timeline-row], [data-session-title]"),
      )
      if (!scroller) {
        return {
          ids: [],
          visibleIds: [],
          messageIds: [],
          visibleMessageIds: [],
          topVisibleId: undefined,
          signature: "",
          scrollTop: 0,
          scrollHeight: 0,
          clientHeight: 0,
          errorToasts: smoke.__timelineSmokeErrorToasts ?? [],
          forbiddenText: smoke.__timelineSmokeForbiddenText ?? [],
        }
      }

      const ids: string[] = []
      const visibleIds: string[] = []
      const scrollerRect = scroller.getBoundingClientRect()
      let topVisibleId: string | undefined
      for (const el of scroller.querySelectorAll<HTMLElement>(partSelector)) {
        const next = idsOf(el)
        ids.push(...next)

        const rect = el.getBoundingClientRect()
        if (rect.bottom >= scrollerRect.top && rect.top <= scrollerRect.bottom) {
          if (!topVisibleId) topVisibleId = next[0]
          visibleIds.push(...next)
        }
      }

      const messageIds: string[] = []
      const visibleMessageIds: string[] = []
      const rows = [...scroller.querySelectorAll<HTMLElement>("[data-message-id]")].map((el) => {
        const rect = el.getBoundingClientRect()
        const id = el.dataset.messageId
        if (id) {
          messageIds.push(id)
          if (rect.bottom >= scrollerRect.top && rect.top <= scrollerRect.bottom) visibleMessageIds.push(id)
        }
        return {
          id,
          top: Math.round(rect.top),
          bottom: Math.round(rect.bottom),
        }
      })
      const signature = JSON.stringify({
        top: Math.round(scroller.scrollTop),
        height: Math.round(scroller.scrollHeight),
        rows,
        ids,
      })

      return {
        ids,
        visibleIds,
        messageIds,
        visibleMessageIds,
        topVisibleId,
        signature,
        scrollTop: Math.round(scroller.scrollTop),
        scrollHeight: Math.round(scroller.scrollHeight),
        clientHeight: Math.round(scroller.clientHeight),
        errorToasts: smoke.__timelineSmokeErrorToasts ?? [],
        forbiddenText: smoke.__timelineSmokeForbiddenText ?? [],
      }
    }
    let recordFrame: number | undefined
    const record = () => {
      for (const toast of document.querySelectorAll<HTMLElement>('[data-component="toast"][data-variant="error"]')) {
        const text = toast.textContent?.trim()
        if (text && !smoke.__timelineSmokeErrorToasts!.includes(text)) smoke.__timelineSmokeErrorToasts!.push(text)
      }
      const text = document.body?.textContent ?? ""
      for (const value of ["Load details", "Show earlier steps"]) {
        if (text.includes(value) && !smoke.__timelineSmokeForbiddenText!.includes(value)) {
          smoke.__timelineSmokeForbiddenText!.push(value)
        }
      }
    }
    const start = () => {
      const root = document.documentElement ?? document.body
      if (!root) return
      new MutationObserver(() => {
        if (recordFrame) return
        recordFrame = requestAnimationFrame(() => {
          recordFrame = undefined
          record()
        })
      }).observe(root, { childList: true, subtree: true })
      record()
    }
    if (document.documentElement ?? document.body) start()
    else document.addEventListener("DOMContentLoaded", start, { once: true })
  })
}

async function expectCanScrollToStart(
  page: Page,
  expectedPartIDs: string[],
  expectedMessageIDs: string[],
  errors: string[],
) {
  await pointAtTimeline(page)
  const seenParts = new Set<string>()
  const seenMessages = new Set<string>()
  const samples: TraversalSample[] = []
  let current = await timelineState(page)
  let unchangedAtTop = 0

  for (let attempt = 0; attempt < 600; attempt++) {
    collectSeen(current, seenParts, seenMessages)
    samples.push(sampleTraversal(current, seenParts.size, seenMessages.size))
    expectNoSmokeErrors(errors, current.errorToasts, current.forbiddenText)
    expectOrderedIDs(expectedPartIDs, current.ids, "mounted part")
    expectOrderedIDs(expectedPartIDs, current.visibleIds, "visible part")
    expectOrderedIDs(expectedMessageIDs, unique(current.messageIds), "mounted message")
    expectOrderedIDs(expectedMessageIDs, unique(current.visibleMessageIds), "visible message")

    if (
      current.scrollTop <= 1 &&
      seenParts.size === expectedPartIDs.length &&
      seenMessages.size === expectedMessageIDs.length
    ) {
      expectCompleteScroll(current, expectedPartIDs, expectedMessageIDs, seenParts, seenMessages, samples)
      return
    }

    const before = current
    const changed = await scrollTimelineUp(page, current)
    current = await timelineState(page)
    if (!changed && current.signature === before.signature && current.scrollTop <= 1) unchangedAtTop++
    else unchangedAtTop = 0
    if (unchangedAtTop >= 2) break
  }

  collectSeen(current, seenParts, seenMessages)
  samples.push(sampleTraversal(current, seenParts.size, seenMessages.size))
  expectCompleteScroll(current, expectedPartIDs, expectedMessageIDs, seenParts, seenMessages, samples)
}

async function timelineState(page: Page) {
  return page.evaluate(
    () =>
      (window as SmokeWindow).__timelineSmokeState?.() ?? {
        ids: [],
        visibleIds: [],
        messageIds: [],
        visibleMessageIds: [],
        topVisibleId: undefined,
        signature: "",
        scrollTop: 0,
        scrollHeight: 0,
        clientHeight: 0,
        errorToasts: [],
        forbiddenText: [],
      },
  )
}

function timelineScroller(page: Page) {
  return page.locator('[data-slot="scroll-view-viewport"]', { has: page.locator("[data-timeline-row]") })
}

async function pointAtTimeline(page: Page) {
  const box = await timelineScroller(page).boundingBox()
  if (!box) throw new Error("Timeline scroller is not visible")
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
}

async function scrollTimelineUp(page: Page, before: SmokeState) {
  return page.evaluate(
    (prev) =>
      new Promise<boolean>((resolve) => {
        const scroller = [...document.querySelectorAll<HTMLElement>('[data-slot="scroll-view-viewport"]')].find((el) =>
          el.querySelector("[data-timeline-row], [data-session-title]"),
        )
        if (!scroller) {
          resolve(false)
          return
        }

        scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -1, deltaMode: 0 }))
        scroller.scrollTop = Math.max(0, scroller.scrollTop - Math.max(80, Math.round(scroller.clientHeight * 0.45)))

        const read = () => (window as SmokeWindow).__timelineSmokeState?.().signature ?? ""
        let frames = 0
        let stableFrames = 0
        let last = ""
        let changed = false
        const check = () => {
          const current = read()
          if (current !== prev) changed = true
          if (current === last) stableFrames++
          else {
            stableFrames = 0
            last = current
          }
          if (changed && stableFrames >= 2) {
            resolve(true)
            return
          }
          frames++
          if (frames >= 30) {
            resolve(changed)
            return
          }
          requestAnimationFrame(check)
        }
        requestAnimationFrame(check)
      }),
    before.signature,
  )
}

function expectOrderedIDs(expected: string[], actual: string[], label: string) {
  expect(actual.length, `${label} ids should not be empty`).toBeGreaterThan(0)
  const actualSet = new Set(actual)
  expect(actual, `${label} ids`).toEqual(expected.filter((id) => actualSet.has(id)))
}

function unique(values: string[]) {
  return values.filter((value, index) => values.indexOf(value) === index)
}

function collectSeen(state: SmokeState, seenParts: Set<string>, seenMessages: Set<string>) {
  for (const id of state.ids) seenParts.add(id)
  for (const id of state.visibleIds) seenParts.add(id)
  for (const id of state.messageIds) seenMessages.add(id)
  for (const id of state.visibleMessageIds) seenMessages.add(id)
}

type TraversalSample = ReturnType<typeof sampleTraversal>

function sampleTraversal(state: SmokeState, seenParts: number, seenMessages: number) {
  return {
    seenParts,
    seenMessages,
    mounted: state.ids.length,
    visible: state.visibleIds.length,
    mountedMessages: unique(state.messageIds).length,
    visibleMessages: unique(state.visibleMessageIds).length,
    top: state.scrollTop,
    height: state.scrollHeight,
    first: state.ids[0],
    last: state.ids.at(-1),
    topVisible: state.topVisibleId,
    visibleFirst: state.visibleIds[0],
    visibleLast: state.visibleIds.at(-1),
  }
}

function sampleSummary(samples: TraversalSample[]) {
  return samples
    .filter((_, index) => index % Math.max(1, Math.floor(samples.length / 8)) === 0 || index === samples.length - 1)
    .map(
      (sample, index) =>
        `${index}: seenParts=${sample.seenParts} seenMessages=${sample.seenMessages} mounted=${sample.mounted}/${sample.mountedMessages} visible=${sample.visible}/${sample.visibleMessages} top=${sample.top}/${sample.height} first=${sample.first} last=${sample.last} topVisible=${sample.topVisible} visible=${sample.visibleFirst}..${sample.visibleLast}`,
    )
    .join("\n")
}

async function waitForTimelineStable(page: Page) {
  await page.waitForFunction(
    () =>
      new Promise<boolean>((resolve) => {
        requestAnimationFrame(() => {
          const a = (window as SmokeWindow).__timelineSmokeState?.().signature ?? ""
          requestAnimationFrame(() => {
            const b = (window as SmokeWindow).__timelineSmokeState?.().signature ?? ""
            requestAnimationFrame(() =>
              resolve(!!a && a === b && b === ((window as SmokeWindow).__timelineSmokeState?.().signature ?? "")),
            )
          })
        })
      }),
  )
}

async function expectSessionTimelineReady(
  page: Page,
  expectedPartIDs: string[],
  expectedMessageIDs: string[],
  errors: string[],
) {
  await waitForTimelineStable(page)
  for (const text of forbiddenText) await expect(page.getByText(text)).toHaveCount(0)
  const currentState = await timelineState(page)
  expectNoSmokeErrors(errors, currentState.errorToasts, currentState.forbiddenText)
  expectOrderedIDs(expectedPartIDs, currentState.ids, "mounted part")
  expectOrderedIDs(expectedPartIDs, currentState.visibleIds, "visible part")
  expectOrderedIDs(expectedMessageIDs, unique(currentState.messageIds), "mounted message")
  expectOrderedIDs(expectedMessageIDs, unique(currentState.visibleMessageIds), "visible message")
}

function expectCompleteScroll(
  state: SmokeState,
  expectedPartIDs: string[],
  expectedMessageIDs: string[],
  seenParts: Set<string>,
  seenMessages: Set<string>,
  samples: TraversalSample[],
) {
  expect(state.scrollTop, `timeline should reach the start\n${sampleSummary(samples)}`).toBeLessThanOrEqual(1)
  expect(
    expectedPartIDs.filter((id) => !seenParts.has(id)),
    `missing visible timeline parts\n${sampleSummary(samples)}`,
  ).toEqual([])
  expect(
    expectedMessageIDs.filter((id) => !seenMessages.has(id)),
    `missing visible messages\n${sampleSummary(samples)}`,
  ).toEqual([])
  expect(new Set(expectedPartIDs).size).toBe(expectedPartIDs.length)
  expect(new Set(expectedMessageIDs).size).toBe(expectedMessageIDs.length)
  expect(expectedPartIDs.length).toBe(331)
}

async function selectHomeProject(page: Page, projectName: string) {
  await page.goto("/")
  await page.getByRole("button", { name: projectName, exact: true }).click()
  await expect(page).toHaveURL(/\/session$/)
}

async function navigateToSession(page: Page, directory: string, sessionId: string, expectedTitle: string) {
  await page.goto(`/${base64Encode(directory)}/session/${sessionId}`)
  await expect(
    page.locator('[data-component="session-tab"][data-active="true"]').filter({ hasText: expectedTitle }),
  ).toBeVisible()
}

async function expectSessionReady(page: Page) {
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  await expect(page.locator('[data-slot="session-render-overlay"]')).toHaveCount(0)
  const scroller = page
    .locator('[data-slot="scroll-view-viewport"]')
    .filter({ has: page.locator("[data-timeline-key]") })
    .first()
  await expect(scroller).toBeVisible()
  await expect
    .poll(() =>
      scroller.evaluate((root) => {
        const viewport = root.getBoundingClientRect()
        const rows = [...root.querySelectorAll<HTMLElement>("[data-timeline-key]")].filter((row) => {
          const rect = row.getBoundingClientRect()
          return rect.bottom > viewport.top && rect.top < viewport.bottom
        })
        return (
          rows.length > 0 &&
          rows.some((row) => !!row.textContent?.trim() || !!row.querySelector("img,svg,canvas,video")) &&
          rows.every((row) => {
            const measured = row.querySelector<HTMLElement>("[data-index]")
            return !!measured && getComputedStyle(measured).contentVisibility === "visible"
          })
        )
      }),
    )
    .toBe(true)
}
