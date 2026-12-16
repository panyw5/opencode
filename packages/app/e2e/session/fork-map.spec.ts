import { expect, test } from "../fixtures"
import { sessionIDFromUrl } from "../actions"

test("rail map shares history and jumps from a fork to the original message", async ({ page, sdk, withProject }) => {
  await withProject(async ({ directory, gotoSession, trackSession }) => {
    const root = (await sdk.session.create({ directory, title: "Original" })).data!
    trackSession(root.id)
    const send = (sessionID: string, text: string) =>
      sdk.session.prompt({
        directory,
        sessionID,
        noReply: true,
        model: { providerID: "opencode", modelID: "gpt-5-nano" },
        parts: [{ type: "text", text }],
      })
    await send(root.id, "Shared starting point")
    const child = (await sdk.session.create({ directory, title: "Fork" })).data!
    trackSession(child.id)
    await send(child.id, "Shared starting point")
    const original = (await send(root.id, "Original continuation")).data!
    await send(child.id, `Alternative continuation\n\n${"A long paragraph.\n\n".repeat(180)}**Last paragraph**`)
    // Model the native copy edge without requiring a live model to answer a turn.
    let release!: () => void
    const graphReady = new Promise<void>((resolve) => {
      release = resolve
    })
    await page.route(
      (url) => url.pathname === "/session/graph",
      async (route) => {
        await graphReady
        return route.fulfill({
          json: {
            nodes: [root, child].map((session) => ({
              id: session.id,
              title: session.title,
              directory,
              kind: "native",
              openable: true,
              access: "live",
              unexpanded: { incoming: 0, outgoing: 0 },
            })),
            edges: [
              {
                id: "fork_test",
                type: "fork",
                strategy: "native-copy",
                source: root.id,
                target: child.id,
                anchor: { kind: "message", store: "legacy", side: "before", messageID: original.info.id },
              },
            ],
            ancestors: [],
            ancestorEdges: [],
            truncated: false,
            ancestorsTruncated: false,
            snapshotVersion: "1",
          },
        })
      },
    )
    await gotoSession(child.id)
    await page.locator('[data-action="fork-map"]').click()
    const map = page.getByTestId("fork-map")
    const active = map.locator('[aria-current="location"]')
    await expect(active).toBeInViewport()
    const position = await active.boundingBox()
    release()
    const bubbles = map.getByRole("button")
    const originalBubble = bubbles.filter({ hasText: "Original continuation" })
    const bubble = bubbles.filter({ hasText: "Alternative continuation" })
    await expect(originalBubble).toBeVisible()
    await expect.poll(() => active.boundingBox()).toEqual(position)
    await expect(bubbles.filter({ hasText: "Shared starting point" })).toHaveCount(1)
    await expect(bubble).toBeVisible()
    const panel = page.locator('[data-slot="session-main-panel"]')
    const dialog = page.getByRole("dialog")
    const checkBounds = async () => {
      await panel.evaluate(async (el) => {
        await new Promise(requestAnimationFrame)
        await Promise.allSettled(el.getAnimations().map((animation) => animation.finished))
      })
      await expect.poll(() => dialog.boundingBox()).toEqual(await panel.boundingBox())
    }
    await checkBounds()
    const preview = map.getByTestId("fork-preview")
    await bubble.hover()
    await expect(preview.locator("p").first()).toContainText("Alternative continuation")
    await expect(preview.locator("strong")).toHaveCount(0)
    await expect(preview).toBeInViewport({ ratio: 0.99 })
    await preview.hover()
    await page.mouse.wheel(0, 200)
    await expect.poll(() => preview.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
    await expect
      .poll(async () => {
        await preview.evaluate((el) => {
          el.scrollTop = el.scrollHeight
        })
        return preview.locator("strong").count()
      })
      .toBe(1)
    await expect(preview.locator("strong")).toHaveText("Last paragraph")
    await expect(map).toHaveAttribute("data-zoom", "1")
    await map.hover({ position: { x: 20, y: 20 } })
    await expect(preview).toBeHidden()
    const start = await map.getAttribute("data-x")
    const box = (await map.boundingBox())!
    await page.mouse.move(box.x + 30, box.y + 30)
    await page.mouse.down()
    await page.mouse.move(box.x + 130, box.y + 90, { steps: 5 })
    await page.mouse.up()
    await expect.poll(async () => Number(await map.getAttribute("data-x"))).toBeCloseTo(Number(start) + 100, 0)
    await page.mouse.wheel(0, -80)
    await expect.poll(async () => Number(await map.getAttribute("data-zoom"))).toBeGreaterThan(1)
    const toggle = dialog.locator('[data-action="fork-toggle-tools"]')
    const toolbar = dialog.locator('[data-slot="dialog-title-group"]')
    const checkHover = async () => {
      const buttons = toolbar.getByRole("button")
      for (const button of await buttons.all()) {
        await button.hover()
        await expect(button).toHaveCSS("background-color", /color\(srgb .* \/ 0\.15\)/)
      }
    }
    await checkHover()
    const expanded = (await toolbar.boundingBox())!
    expect(expanded.x + expanded.width / 2).toBeCloseTo(box.x + box.width / 2, 0)
    const transform = () => map.evaluate((el) => [el.dataset.x, el.dataset.y, el.dataset.zoom])
    const before = await transform()
    await toggle.click()
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await checkHover()
    const collapsed = (await toolbar.boundingBox())!
    expect(box.x + box.width - collapsed.x - collapsed.width).toBeLessThan(32)
    expect(box.y + box.height - collapsed.y - collapsed.height).toBeLessThan(32)
    await toggle.click()
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(await transform()).toEqual(before)
    await map.press("0")
    await expect(map).toHaveAttribute("data-x", start!)
    await expect(map).toHaveAttribute("data-zoom", "1")
    await map.press("Home")
    await expect(bubbles.filter({ hasText: "Shared starting point" })).toBeInViewport()
    await expect(bubble).toBeInViewport()
    await map.press("-")
    await expect.poll(async () => Number(await map.getAttribute("data-zoom"))).toBeLessThan(1)
    await page.setViewportSize({ width: 820, height: 640 })
    await checkBounds()
    await map.press("Home")
    await bubble.hover()
    await expect(preview.locator("p").first()).toContainText("Alternative continuation")
    await expect(preview).toBeInViewport({ ratio: 0.99 })
    await dialog.locator('[data-slot="dialog-title"]').hover()
    await expect(preview).toBeHidden()
    await originalBubble.click()
    await expect(map).toBeHidden()
    await expect.poll(() => sessionIDFromUrl(page.url())).toBe(root.id)
    await expect(
      page.locator('[data-timeline-active="true"]').getByText("Original continuation", { exact: true }).first(),
    ).toBeInViewport()
  })
})
