import { test, expect } from "../fixtures"
import { seedProjects, withSession } from "../actions"
import { sessionPath } from "../utils"

test("graph toolbar icon stays inside its hit area at desktop and narrow widths", async ({ page, sdk }) => {
  await withSession(sdk, "toolbar graph bounds", async (source) => {
    const directory = (await sdk.session.get({ sessionID: source.id })).data!.directory
    await seedProjects(page, { directory })
    await page.goto(sessionPath(directory, source.id))
    const entry = page.locator('[data-action="session-graph-family"]')
    await expect(entry).toBeEnabled()
    await expect(entry).toHaveAccessibleName("Current branch family")
    for (const width of [1920, 1440, 1280, 1024, 640, 390]) {
      await page.setViewportSize({ width, height: 900 })
      await expect(entry).toBeInViewport()
      await expect
        .poll(
          () =>
            entry.evaluate((button) => {
              const box = button.getBoundingClientRect()
              const inside = Array.from(button.querySelectorAll("[data-component=icon], span"))
                .filter((child) => child.getClientRects().length > 0)
                .every((child) => {
                  const r = child.getBoundingClientRect()
                  return r.left >= box.left && r.right <= box.right && r.top >= box.top && r.bottom <= box.bottom
                })
              const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest("button")
              const neighbors = Array.from(document.querySelectorAll("#opencode-titlebar-right button"))
                .filter((other) => other !== button && other.getClientRects().length > 0)
                .every((other) => {
                  const r = other.getBoundingClientRect()
                  return r.right <= box.left || r.left >= box.right || r.bottom <= box.top || r.top >= box.bottom
                })
              return { inside, neighbors, hit: hit === button }
            }),
          { message: `Toolbar graph bounds at ${width}px` },
        )
        .toEqual({ inside: true, neighbors: true, hit: true })
      await entry.click()
      const dialog = page.getByRole("dialog", { name: "Session graph", exact: true })
      await expect(dialog).toBeVisible()
      await dialog.getByRole("button", { name: "Close", exact: true }).click()
    }
  })
})
