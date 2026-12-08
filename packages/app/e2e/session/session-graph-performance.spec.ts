import { readFile } from "node:fs/promises"
import { test, expect } from "../fixtures"
import { seedProjects, waitSessionGraphEntry } from "../actions"
import { sessionPath } from "../utils"

const manifest = process.env.FORK_GRAPH_PERF_MANIFEST
test.skip(!manifest, "Opt-in: run validate-fork-performance.ts against an isolated server first")
type Sample = { shape: string; count: number; directory: string; source: string; leaf: string }
for (const shape of ["wide", "deep"]) {
  for (const count of [100, 500, 1000]) {
    test(`actual ${shape} ${count} graph load, pagination, culling and interaction`, async ({ page }, testInfo) => {
      test.setTimeout(120_000)
      const samples = JSON.parse(await readFile(manifest!, "utf8")) as Sample[]
      const sample = samples.find((s) => s.shape === shape && s.count === count)!
      expect(sample).toBeTruthy()
      await seedProjects(page, { directory: sample.directory })
      await page.addInitScript(() => {
        ;(window as any).__opencode_e2e = { model: { enabled: true } }
      })
      await page.goto(sessionPath(sample.directory, sample.source))
      await waitSessionGraphEntry(page, sample.source)
      let queries = 0
      const errors: string[] = []
      page.on("console", (message) => {
        if (message.text().includes("[session-graph]")) console.info(`[graph-perf-debug] ${message.text()}`)
      })
      page.on("pageerror", (error) => errors.push(error.message))
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/session/graph") queries++
      })
      const start = performance.now()
      await page.getByRole("button", { name: "Current branch family", exact: true }).click()
      const graph = page.locator('[data-component="session-graph"]')
      await expect(graph.locator("[data-graph-node]").first()).toBeAttached()
      const firstPaintMs = performance.now() - start
      await graph.getByRole("button", { name: "All sessions", exact: true }).click()
      const legend = graph.locator('p[aria-live="polite"]')
      await expect(legend).toContainText("100 loaded")
      for (let loaded = 100; loaded < count; loaded += 100) {
        await graph.getByRole("button", { name: "Load more sessions", exact: true }).click()
        await expect(legend).toContainText(`${Math.min(loaded + 100, count)} loaded`)
      }
      const fullLoadMs = performance.now() - start
      const canvas = graph.locator('[data-component="session-graph-canvas"]')
      const zoomStart = performance.now()
      await graph.getByRole("button", { name: "Zoom in", exact: true }).click()
      await expect(canvas).toHaveAttribute("data-zoom", /.+/)
      const zoomMs = performance.now() - zoomStart
      const searchStart = performance.now()
      await graph.getByRole("searchbox").fill(sample.source)
      await graph.locator(".session-graph-results").getByRole("button").first().click()
      await expect(graph.locator(`[data-graph-node="${sample.source}"]`)).toHaveAttribute("data-selected", "true")
      const searchMs = performance.now() - searchStart
      const renderedNodes = await graph.locator("[data-graph-node]").count()
      expect(renderedNodes).toBeLessThan(count)
      expect(errors).toEqual([])
      const result = { shape, count, firstPaintMs, fullLoadMs, zoomMs, searchMs, renderedNodes, queries }
      console.info(`[graph-perf] ${JSON.stringify(result)}`)
      await testInfo.attach("measurements", { body: JSON.stringify(result, null, 2), contentType: "application/json" })
      await page.screenshot({ path: testInfo.outputPath(`graph-${shape}-${count}.png`) })
    })
  }
}
