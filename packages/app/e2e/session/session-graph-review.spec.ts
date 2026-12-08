import { test, expect } from "../fixtures"
import { cleanupSession, openPalette, seedProjects, withSession } from "../actions"
import { sessionPath } from "../utils"
import { promptSelector } from "../selectors"
import { readFile } from "node:fs/promises"

test("closed A's late success preserves B's unknown request across reload and same-ID retry", async ({ page, sdk }) => {
  await withSession(sdk, "late response A", async (source) => {
    const other = (await sdk.session.create({ title: `unknown request B ${crypto.randomUUID()}` })).data!
    const directory = (await sdk.session.get({ sessionID: source.id })).data!.directory
    const targets: string[] = []
    const requests = { a: "", b: [] as string[] }
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    await page.route(
      (url) => url.pathname === `/session/${source.id}/fork` || url.pathname === `/session/${other.id}/fork`,
      async (route) => {
        if (route.request().method() !== "POST") return route.continue()
        const body = route.request().postDataJSON()
        const isA = new URL(route.request().url()).pathname === `/session/${source.id}/fork`
        if (isA) requests.a = body.requestID
        else requests.b.push(body.requestID)
        const response = await route.fetch()
        targets.push((await response.json()).id)
        if (isA) await pending
        else if (requests.b.length === 1) return route.abort("failed")
        await route.fulfill({ response })
      },
    )
    const submit = async () => {
      await page.getByRole("button", { name: "Current branch family", exact: true }).click()
      await page.getByRole("button", { name: "Create independent branch", exact: true }).click()
      const form = page.getByRole("dialog", { name: "Create independent branch", exact: true })
      await form.getByRole("combobox", { name: "Fork strategy" }).selectOption("native-copy")
      await form.getByRole("button", { name: "Preview and validate snapshot" }).click()
      await expect(form.getByText(/Snapshot validated/)).toBeVisible()
      await form.getByRole("button", { name: "Create independent branch", exact: true }).click()
      return form
    }
    const storedRequests = () =>
      page.evaluate(() => {
        const key = Object.keys(localStorage).find((key) => key.includes("session.fork.requests.v1"))
        const value = key && localStorage.getItem(key)
        return Object.values(value ? JSON.parse(value).entries : {}).map(
          (entry: any) => entry.request.requestID as string,
        )
      })
    try {
      await seedProjects(page, { directory })
      await page.goto(sessionPath(directory, source.id))
      const a = await submit()
      await expect.poll(() => requests.a).not.toBe("")
      await a.getByRole("button", { name: "Close", exact: true }).click()
      await expect(a).toHaveCount(0)
      const palette = page.getByRole("dialog")
      const modifier = await page.evaluate(() => (/Mac|iPod|iPhone|iPad/.test(navigator.platform) ? "Meta" : "Control"))
      await expect(async () => {
        await page.keyboard.press(`${modifier}+Shift+P`)
        await expect(palette).toBeVisible({ timeout: 200 })
      }).toPass({ timeout: 5000 })
      await palette.getByRole("textbox").first().fill("Recent sessions")
      await palette.getByText("Recent sessions", { exact: true }).click()
      const recent = page.getByRole("dialog", { name: "Recent sessions", exact: true })
      await recent.getByRole("textbox").fill(other.title)
      await recent.getByText(other.title, { exact: true }).click()
      await expect(page).toHaveURL(new RegExp(`/session/${other.id}$`))
      const b = await submit()
      await expect(b.getByRole("alert")).toBeVisible()
      release()
      // Wait for the old continuation to finish its own durable forget before
      // checking B. A lost request ID here could create a second remote branch.
      await expect.poll(storedRequests).not.toContain(requests.a)
      expect(await storedRequests()).toContain(requests.b[0])
      await page.reload()
      await page.getByRole("button", { name: "Current branch family", exact: true }).click()
      await page.getByRole("button", { name: "Create independent branch", exact: true }).click()
      const restored = page.getByRole("dialog", { name: "Create independent branch", exact: true })
      await expect(restored.getByText(/Request frozen/)).toBeVisible()
      await restored.getByRole("button", { name: "Retry same request", exact: true }).click()
      await expect(page).toHaveURL(new RegExp(`/session/${targets[1]}$`))
      expect(requests.b).toEqual([requests.b[0], requests.b[0]])
      expect(new Set(targets).size).toBe(2)
    } finally {
      release()
      for (const sessionID of new Set(targets)) await cleanupSession({ sdk, sessionID })
      await cleanupSession({ sdk, sessionID: other.id })
    }
  })
})

for (const entry of ["command", "recent"] as const)
  test(`uncached route enables the ${entry} graph entry`, async ({ page, sdk }) => {
    await withSession(sdk, "uncached management graph", async (source) => {
      const directory = (await sdk.session.get({ sessionID: source.id })).data!.directory
      let release!: () => void
      const pending = new Promise<void>((resolve) => {
        release = resolve
      })
      await page.route(
        (url) => url.pathname === "/session",
        (route) => (route.request().method() === "GET" ? route.fulfill({ json: [] }) : route.continue()),
      )
      await page.route(
        (url) => url.pathname === `/session/${source.id}` || url.pathname === `/session/${source.id}/overview`,
        async (route) => {
          await pending
          await route.continue()
        },
      )
      await seedProjects(page, { directory })
      await page.goto(sessionPath(directory, source.id))
      try {
        await expect(page.getByRole("button", { name: "Current branch family", exact: true })).toBeEnabled()
        const palette = await openPalette(page, "Shift+P")
        const name = entry === "command" ? "Session graph" : "Recent sessions"
        await palette.getByRole("textbox").first().fill(name)
        await palette.getByText(name, { exact: true }).click()
        if (entry === "recent") {
          const recent = page.getByRole("dialog", { name, exact: true })
          await expect(recent.getByRole("button", { name: "Session graph", exact: true })).toBeEnabled()
          await recent.getByRole("button", { name: "Session graph", exact: true }).click()
        }
        const graph = page.getByRole("dialog", { name: "Session graph", exact: true })
        await expect(graph).toBeVisible()
        release()
        await expect(graph.locator(`[data-graph-node="${source.id}"]`)).toBeAttached()
      } finally {
        release()
      }
    })
  })

test("graph before-user fork restores the same text and image draft as the message action without sending it", async ({
  page,
  sdk,
}) => {
  await withSession(sdk, "before user draft", async (source) => {
    const directory = (await sdk.session.get({ sessionID: source.id })).data!.directory
    const branches: string[] = []
    try {
      const image = await readFile(new URL("../../../ui/src/assets/icons/app/terminal.png", import.meta.url))
      await sdk.session.prompt({
        sessionID: source.id,
        noReply: true,
        model: { providerID: "fixture", modelID: "fork-test" },
        parts: [
          { type: "text", text: "restore my question and image" },
          {
            type: "file",
            mime: "image/png",
            filename: "fork-draft.png",
            url: `data:image/png;base64,${image.toString("base64")}`,
          },
        ],
      })
      await seedProjects(page, { directory })
      await page.goto(sessionPath(directory, source.id))
      await page.getByText("restore my question and image", { exact: true }).hover()
      await page.getByRole("button", { name: "Fork to new session", exact: true }).click()
      const create = async () => {
        const form = page.getByRole("dialog", { name: "Create independent branch", exact: true })
        await form.getByRole("combobox", { name: "Fork strategy" }).selectOption("native-copy")
        await form.getByRole("button", { name: "Preview and validate snapshot" }).click()
        await expect(form.getByText(/Snapshot validated/)).toBeVisible()
        const response = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === `/session/${source.id}/fork` && response.request().method() === "POST",
        )
        await form.getByRole("button", { name: "Create independent branch", exact: true }).click()
        const target = (await (await response).json()).id as string
        branches.push(target)
        await expect(page).toHaveURL(new RegExp(`/session/${target}$`))
        await expect(page.locator(promptSelector)).toContainText("restore my question and image")
        await expect(page.locator('[data-attachment-kind="image"] img[alt="fork-draft.png"]')).toBeVisible()
        expect((await sdk.session.messages({ sessionID: target })).data).toHaveLength(0)
      }
      await create()
      await page.getByRole("button", { name: "Current branch family", exact: true }).click()
      await page.getByRole("button", { name: "Go to source anchor", exact: true }).click()
      await page
        .getByRole("dialog", { name: "Source anchor message", exact: true })
        .getByRole("button", { name: "Create independent branch", exact: true })
        .click()
      await create()
      expect(branches[0]).not.toBe(branches[1])
    } finally {
      for (const sessionID of branches) await cleanupSession({ sdk, sessionID })
    }
  })
})

test("selected details follow passive revisions and distinguish remote identity from first-input delivery", async ({
  page,
  sdk,
}) => {
  await withSession(sdk, "passive seed details source", async (source) => {
    const request = {
      sessionID: source.id,
      requestID: crypto.randomUUID(),
      strategy: "context-seed" as const,
      target: { backend: "native" as const },
      anchor: { kind: "end" as const, basis: "local-snapshot" as const },
    }
    const preview = (await sdk.session.forkPreview(request)).data!
    const branch = (
      await sdk.session.fork({ ...request, seedConsent: { previewHash: preview.previewHash!, acceptOmissions: true } })
    ).data!
    let release = () => {}
    try {
      const family = (await sdk.session.graph({ focus: branch.id })).data!
      const original = (
        await sdk.session.forkOperation({ forkID: family.edges.find((edge) => edge.target === branch.id)!.id })
      ).data!
      let revision = 0
      const status = () => (revision === 4 ? "failed" : revision ? "ready" : "preparing")
      let operationReads = 0
      const old = new Promise<void>((resolve) => {
        release = resolve
      })
      await page.route("**/session/graph?**", async (route) => {
        const response = await route.fetch()
        const value = await response.json()
        value.snapshotVersion = `review-${revision}`
        value.nodes = value.nodes.map((node: any) =>
          node.id === branch.id
            ? {
                ...node,
                fork: {
                  ...node.fork,
                  status: status(),
                  phase: `fixture-${status()}`,
                },
              }
            : node,
        )
        await route.fulfill({ response, json: value })
      })
      await page.route(`**/session/fork/${original.id}**`, async (route) => {
        operationReads++
        const at = revision
        if (operationReads === 1) await old
        await route.fulfill({
          json: {
            ...original,
            revision: at,
            status: at === 4 ? "failed" : at ? "ready" : "preparing",
            phase: `fixture-${at === 4 ? "failed" : at ? "ready" : "preparing"}`,
            error: at === 4 ? { code: "FIXTURE_FAILURE", message: "passive failure", retryable: true } : undefined,
            remoteOutcome: "known",
            seed: { ...original.seed, delivery: at < 2 ? "pending" : at === 2 ? "admitted" : "unknown" },
          },
        })
      })
      await seedProjects(page, { directory: branch.directory })
      await page.goto(sessionPath(branch.directory, branch.id))
      await page.getByRole("button", { name: "Current branch family", exact: true }).click()
      await expect.poll(() => operationReads).toBe(1)
      const graph = page.locator('[data-component="session-graph"]')
      const advance = async (delivery: string) => {
        revision++
        await sdk.session.update({ sessionID: branch.id, title: `passive revision ${revision}` })
        await expect(graph.locator(`[data-seed-delivery="${delivery}"]`)).toBeVisible()
        await expect(graph.locator(`[data-graph-node="${branch.id}"]`)).toHaveAttribute("data-selected", "true")
      }
      await advance("pending")
      release()
      await expect(graph.getByText(/fixture-ready/)).toBeVisible()
      await expect(graph.getByText(/fixture-preparing/)).toHaveCount(0)
      await advance("admitted")
      await advance("unknown")
      await expect(graph.getByText(/first-input delivery unknown/)).toBeVisible()
      await expect(graph.getByText(/Remote outcome unknown/)).toHaveCount(0)
      await advance("unknown")
      await expect(graph.getByText(/fixture-failed/)).toBeVisible()
      await expect(graph.getByText("FIXTURE_FAILURE: passive failure", { exact: true })).toBeVisible()
      await expect(graph.getByRole("button", { name: "Retry recoverable operation", exact: true })).toBeEnabled()
      await advance("unknown")
      await expect(graph.getByText(/fixture-ready/)).toBeVisible()
      await expect(graph.getByText(/FIXTURE_FAILURE/)).toHaveCount(0)
      await expect(graph.getByRole("button", { name: "Retry recoverable operation", exact: true })).toHaveCount(0)
      await page.setViewportSize({ width: 390, height: 844 })
      await graph.getByRole("button", { name: "Show graph", exact: true }).click()
      const help = graph.locator(".session-graph-help")
      const keyboard = await help.nth(0).boundingBox()
      const legend = await help.nth(1).boundingBox()
      expect(keyboard).toBeTruthy()
      expect(legend).toBeTruthy()
      expect(keyboard!.y + keyboard!.height).toBeLessThanOrEqual(legend!.y + 1)
    } finally {
      release()
      await page.unrouteAll({ behavior: "wait" })
      await cleanupSession({ sdk, sessionID: branch.id })
    }
  })
})
