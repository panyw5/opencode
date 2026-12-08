import { test, expect } from "../fixtures"
import { cleanupSession, seedProjects, withSession } from "../actions"
import { sessionPath } from "../utils"

test("revocation fences a held authorized list and late metadata without removing its independent branch", async ({
  page,
  sdk,
}) => {
  test.skip(!process.env.FORK_REVIEW_CONTROL, "Opt-in isolated grant withdrawal controller required")
  await withSession(sdk, `private revoked title ${crypto.randomUUID()}`, async (source) => {
    const branch = (await sdk.session.fork({ sessionID: source.id, requestID: crypto.randomUUID() })).data!
    const title = `independent branch ${crypto.randomUUID()}`
    await sdk.session.update({ sessionID: branch.id, title })
    const directory = (await sdk.session.get({ sessionID: branch.id })).data!.directory
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    let held = false
    let revoked = false
    let blocked = false
    let commits: string[] = []
    page.on("console", (message) => {
      const text = message.text()
      if (text.includes("[session-list] revoked") && text.includes(source.id)) revoked = true
      if (text.includes("blocked revoked metadata") && text.includes(source.id)) blocked = true
      if (text.includes(`[session-list] commit directory=${directory} `)) commits.push(text)
    })
    await page.route(
      (url) => url.pathname === "/session",
      async (route) => {
        if (route.request().method() !== "GET" || held) return route.continue()
        const response = await route.fetch()
        const snapshot = await response.json()
        if (!Array.isArray(snapshot) || !snapshot.some((item) => item.id === source.id))
          return route.fulfill({ response })
        held = true
        console.info(`[fork-revocation] phase=list-held sid=${source.id}`)
        await pending
        await route.fulfill({ response, json: snapshot })
      },
    )
    try {
      await seedProjects(page, { directory })
      await page.goto(sessionPath(directory, branch.id))
      console.info(`[fork-revocation] phase=navigated sid=${source.id}`)
      await expect.poll(() => held).toBe(true)
      const control = process.env.FORK_REVIEW_CONTROL!
      expect((await page.request.post(control, { data: { sessionID: source.id } })).ok()).toBe(true)
      await expect.poll(() => revoked).toBe(true)
      console.info(`[fork-revocation] phase=revoked sid=${source.id}`)
      commits = []
      const finishedList = page.waitForResponse(
        (response) => new URL(response.url()).pathname === "/session" && response.request().method() === "GET",
      )
      release()
      await finishedList
      await expect.poll(() => commits.length).toBeGreaterThan(0)
      expect(commits.every((text) => !text.includes(source.id))).toBe(true)
      console.info(`[fork-revocation] phase=old-list-committed sid=${source.id}`)
      await expect(page.getByText(source.title, { exact: true })).toHaveCount(0)
      await expect(page.getByRole("button", { name: "Current branch family", exact: true })).toBeEnabled()
      const beforeRecheck = commits.length
      expect((await page.request.post(control, { data: { sessionID: source.id, late: true } })).ok()).toBe(true)
      await expect.poll(() => blocked).toBe(true)
      await expect.poll(() => commits.length).toBeGreaterThan(beforeRecheck)
      expect(commits.every((text) => !text.includes(source.id))).toBe(true)
      console.info(`[fork-revocation] phase=fresh-recheck-committed sid=${source.id}`)
      await expect(page.getByText(source.title, { exact: true })).toHaveCount(0)
      expect((await sdk.session.get({ sessionID: branch.id })).data!.title).toBe(title)
      await page.getByRole("button", { name: "Current branch family", exact: true }).click()
      await expect(page.locator(`[data-graph-node="${branch.id}"]`)).toBeAttached()
      await expect(page.locator(`[data-graph-node="${source.id}"]`)).toBeAttached()
      await expect(
        page.getByRole("dialog", { name: "Session graph", exact: true }).getByText(source.title, { exact: true }),
      ).toHaveCount(0)
    } finally {
      release()
      await cleanupSession({ sdk, sessionID: branch.id })
    }
  })
})
