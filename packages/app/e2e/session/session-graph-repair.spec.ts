import { readFile } from "node:fs/promises"
import { test, expect } from "../fixtures"
import { seedProjects, waitSessionGraphEntry } from "../actions"
import { sessionPath } from "../utils"

const root = process.env.FORK_REPAIR_ROOT
test.skip(!root, "Opt-in isolated repair server and continuous writer required")
const writerCount = async () =>
  Number(
    (await readFile(process.env.FORK_REPAIR_WRITER_LOG ?? "/tmp/opencode-fork-r2-writer.log", "utf8"))
      .match(/WRITER_PROGRESS forks=(\d+)/g)
      ?.at(-1)
      ?.split("=")
      .at(-1),
  )

test("continuous foreign forks cannot starve a thousand-node graph, pagination or its scoped cursor", async ({
  page,
}, info) => {
  test.setTimeout(120_000)
  const manifest = JSON.parse(await readFile(`${root}/repair.json`, "utf8"))
  const before = await writerCount()
  const errors: string[] = []
  page.on("console", (message) => {
    if (message.text().includes("[session-graph]")) console.info(`[repair-graph-debug] ${message.text()}`)
  })
  page.on("pageerror", (error) => errors.push(error.message))
  await seedProjects(page, { directory: manifest.directory })
  await page.addInitScript(() => {
    ;(window as any).__opencode_e2e = { model: { enabled: true } }
  })
  await page.goto(sessionPath(manifest.directory, manifest.source))
  await waitSessionGraphEntry(page, manifest.source)
  const start = performance.now()
  await page.getByRole("button", { name: "Current branch family", exact: true }).click()
  const graph = page.locator('[data-component="session-graph"]')
  await expect(graph.locator("[data-graph-node]").first()).toBeAttached()
  const firstPaintMs = performance.now() - start
  await graph.getByRole("button", { name: "All sessions", exact: true }).click()
  const summary = graph.locator('p[aria-live="polite"]')
  await expect(summary).toContainText("100 loaded")
  for (let loaded = 200; loaded <= manifest.count; loaded += 100) {
    await graph.getByRole("button", { name: "Load more sessions", exact: true }).click()
    await expect(summary).toContainText(`${loaded} loaded`)
  }
  const fullMs = performance.now() - start
  // Pagination checks complete snapshots while the writer remains active;
  // cursor verification is a real API read, not a mocked graph response.
  const response = await page.request.get(
    `${manifest.base}/session/graph?focus=${manifest.source}&limit=1&cursor=${encodeURIComponent(manifest.cursor)}`,
    { headers: { "x-opencode-directory": manifest.directory } },
  )
  expect(response.status()).toBe(200)
  expect((await response.json()).snapshotVersion).toBe(manifest.version)
  await graph.getByRole("button", { name: "Zoom in", exact: true }).click()
  await graph.getByRole("searchbox").fill(manifest.source)
  await graph.locator(".session-graph-results").getByRole("button").first().click()
  await expect(graph.locator(`[data-graph-node="${manifest.source}"]`)).toHaveAttribute("data-selected", "true")
  await expect(summary).toContainText(`${manifest.count} loaded`)
  const after = await writerCount()
  expect(after).toBeGreaterThan(before)
  expect(errors).toEqual([])
  const sample = {
    firstPaintMs,
    fullMs,
    writerBefore: before,
    writerAfter: after,
    rendered: await graph.locator("[data-graph-node]").count(),
  }
  console.info(`[repair-graph] ${JSON.stringify(sample)}`)
  await info.attach("continuous-writer-measurements", { body: JSON.stringify(sample), contentType: "application/json" })
  await page.screenshot({ path: "/tmp/opencode-fork-r2-continuous.png" })
})

test("real empty ACP restoration failure offers a separate native seed with fresh preview and consent", async ({
  page,
}) => {
  test.skip(process.env.FORK_REPAIR_LIVE !== "1", "Opt-in real adapter session creation, no probe prompts")
  const live = JSON.parse(await readFile(`${root}/live-repair.json`, "utf8"))
  await seedProjects(page, { directory: live.directory })
  await page.addInitScript(() => {
    ;(window as any).__opencode_e2e = { model: { enabled: true } }
  })
  await page.goto(sessionPath(live.directory, live.source))
  await waitSessionGraphEntry(page, live.source)
  await page.getByRole("button", { name: "Current branch family", exact: true }).click()
  await page.getByRole("button", { name: "Create independent branch", exact: true }).click()
  const form = page.getByRole("dialog", { name: "Create independent branch", exact: true })
  await form.getByRole("combobox", { name: "Fork strategy", exact: true }).selectOption("context-seed")
  await form.getByRole("combobox", { name: "Independent target backend", exact: true }).selectOption("acp")
  await form.getByRole("button", { name: "Preview and validate snapshot", exact: true }).click()
  await form.getByRole("checkbox").check()
  const finished = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/session/${live.source}/fork` && response.request().method() === "POST",
  )
  await form.getByRole("button", { name: "Create independent branch", exact: true }).click()
  const failure = await finished
  expect(failure.status()).toBe(409)
  const detail = await failure.json()
  expect(detail.code).toBe("ACP_EMPTY_SESSION_UNRESTORABLE")
  await expect(form.getByText("No probe prompt was sent.", { exact: false })).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  await form.getByRole("button", { name: "Choose native OpenCode reference context", exact: true }).click()
  await expect(form.getByRole("combobox", { name: "Independent target backend", exact: true })).toHaveValue("native")
  await expect(form.getByRole("button", { name: "Create independent branch", exact: true })).toBeDisabled()
  await form.getByRole("button", { name: "Preview and validate snapshot", exact: true }).click()
  await expect(form.getByRole("checkbox")).not.toBeChecked()
  const operation = await page.request.get(`${live.base}/session/fork/${detail.forkID}`, {
    headers: { "x-opencode-directory": live.directory },
  })
  expect((await operation.json()).status).toBe("failed")
  await page.screenshot({ path: "/tmp/opencode-fork-r2-native-alternative.png" })
})
