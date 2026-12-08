import { test, expect } from "../fixtures"
import { openPalette, seedProjects, waitSessionGraphEntry, withSession } from "../actions"
import type { SessionGraphNode, SessionGraphPage } from "@opencode-ai/sdk/v2/client"
import { serverUrl, sessionPath } from "../utils"

test("workspace scope reaches graph, details, fork lifecycle and both anchor stores without leaking into local views", async ({
  page,
  sdk,
  gotoSession,
}) => {
  await withSession(sdk, "workspace UI metadata fixture", async (source) => {
    const original = (await sdk.session.get({ sessionID: source.id })).data!
    const workspace = "wrk_ui_scope_fixture"
    const origin = "ses_workspace_origin_fixture"
    const forkID = "fork_workspace_ui_fixture"
    const scoped = { ...original, workspaceID: workspace }
    const requests: { path: string; workspace: string | null }[] = []
    let store: "legacy" | "v2" = "legacy"
    let cancelled = false
    let retryCount = 0
    let cancelCount = 0
    let pages = 0
    const node = (id: string): SessionGraphNode => ({
      id,
      title: id === source.id ? source.title : "Workspace origin",
      directory: original.directory,
      workspaceID: workspace,
      projectID: original.projectID,
      kind: "native",
      access: "live",
      openable: true,
      runtime: "idle",
      capabilities: {
        strategies: [
          {
            strategy: "native-copy",
            availability: "check-required",
            anchors: ["before", "local-snapshot"],
            restart: "supported",
          },
        ],
        warnings: [],
        revalidateOnCreate: true,
      },
      unexpanded: { incoming: 0, outgoing: 0 },
    })
    const operation = () => ({
      id: forkID,
      sourceSessionID: source.id,
      targetSessionID: "ses_workspace_failed_target",
      source: { directory: original.directory, workspaceID: workspace, projectID: original.projectID },
      target: { directory: original.directory, workspaceID: workspace, projectID: original.projectID },
      targetBackend: { backend: "native" },
      status: "failed",
      phase: cancelled ? "cancelled" : "fixture-copy-failed",
      remoteOutcome: "known",
      error: { code: "FIXTURE_COPY_FAILED", message: "Workspace operation fixture", retryable: !cancelled },
      timeCreated: 1,
    })
    const requireScope = (url: URL) => {
      requests.push({ path: url.pathname, workspace: url.searchParams.get("workspace") })
      expect(url.searchParams.get("workspace")).toBe(workspace)
    }
    await page.route(
      (url) => url.pathname === `/session/${source.id}/overview`,
      async (route) => {
        const response = await route.fetch()
        const overview = await response.json()
        await route.fulfill({ response, json: { ...overview, session: scoped } })
      },
    )
    await page.route(
      (url) => url.pathname === "/session",
      async (route) => {
        if (route.request().method() !== "GET") {
          await route.continue()
          return
        }
        const response = await route.fetch()
        const sessions = await response.json()
        await route.fulfill({
          response,
          json: sessions.map((session: typeof original) => (session.id === source.id ? scoped : session)),
        })
      },
    )
    await page.route(
      (url) => [source.id, origin].some((id) => url.pathname === `/session/${id}`),
      (route) => {
        const url = new URL(route.request().url())
        if (url.searchParams.has("workspace")) requireScope(url)
        return route.fulfill({ json: { ...scoped, id: url.pathname.split("/").at(-1) } })
      },
    )
    await page.route(
      (url) => url.pathname === "/experimental/workspace",
      (route) =>
        route.fulfill({
          json: [
            {
              id: workspace,
              type: "fixture",
              name: "Remote UI fixture",
              directory: original.directory,
              projectID: original.projectID,
              timeUsed: 1,
            },
          ],
        }),
    )
    await page.route(
      (url) => url.pathname === "/session/graph",
      (route) => {
        const url = new URL(route.request().url())
        requests.push({ path: url.pathname, workspace: url.searchParams.get("workspace") })
        const remote = url.searchParams.get("workspace") === workspace
        const response: SessionGraphPage = {
          nodes: remote
            ? [node(source.id), node(origin)]
            : [{ ...node("ses_local_fixture"), title: "Local namespace", workspaceID: undefined }],
          edges: remote
            ? [
                {
                  id: "fork_anchor_fixture",
                  type: "fork",
                  source: origin,
                  target: source.id,
                  strategy: "native-copy",
                  status: "ready",
                  anchor: { kind: "message", store, messageID: "msg_workspace_anchor", side: "before" },
                },
              ]
            : [],
          ancestorEdges: [],
          ancestors: [],
          ancestorsTruncated: false,
          truncated: false,
          snapshotVersion: "workspace-fixture",
        }
        return route.fulfill({ json: response })
      },
    )
    await page.route(
      (url) => [source.id, origin].some((id) => url.pathname === `/session/${id}/fork-capabilities`),
      (route) => {
        requireScope(new URL(route.request().url()))
        return route.fulfill({ json: node(source.id).capabilities })
      },
    )
    await page.route(
      (url) => [source.id, origin].some((id) => url.pathname === `/session/${id}/fork-preview`),
      (route) => {
        requireScope(new URL(route.request().url()))
        return route.fulfill({ json: { snapshot: "workspace-snapshot", omissions: [] } })
      },
    )
    await page.route(
      (url) => [source.id, origin].some((id) => url.pathname === `/session/${id}/fork`),
      (route) => {
        requireScope(new URL(route.request().url()))
        return route.fulfill({
          status: 409,
          json: { code: "FIXTURE_COPY_FAILED", message: "Workspace operation fixture", forkID },
        })
      },
    )
    await page.route(
      (url) => url.pathname.startsWith(`/session/fork/${forkID}`),
      (route) => {
        const url = new URL(route.request().url())
        requireScope(url)
        if (url.pathname.endsWith("/retry")) retryCount++
        if (url.pathname.endsWith("/cancel")) {
          cancelled = true
          cancelCount++
        }
        return route.fulfill({ json: operation() })
      },
    )
    await page.route(
      (url) => url.pathname === `/session/${origin}/message/msg_workspace_anchor`,
      (route) => {
        requireScope(new URL(route.request().url()))
        return route.fulfill({
          json: {
            info: { id: "msg_workspace_anchor", sessionID: origin, role: "user", time: { created: 1 } },
            parts: [{ type: "text", text: "Exact scoped legacy anchor" }],
          },
        })
      },
    )
    await page.route(
      (url) => url.pathname === `/api/session/${origin}/message`,
      (route) => {
        requireScope(new URL(route.request().url()))
        pages++
        return route.fulfill({
          json:
            pages === 1
              ? { items: [], cursor: { next: "older" } }
              : {
                  items: [
                    { id: "msg_workspace_anchor", type: "user", text: "Exact scoped V2 anchor", time: { created: 1 } },
                  ],
                  cursor: {},
                },
        })
      },
    )
    await seedProjects(page, { directory: original.directory })
    await page.goto(sessionPath(original.directory, source.id))
    await waitSessionGraphEntry(page, source.id)
    const palette = await openPalette(page, "Shift+P")
    await palette.getByRole("textbox").fill("fork")
    await palette.getByText("Fork from message", { exact: true }).click()
    let form = page.getByRole("dialog", { name: "Create independent branch", exact: true })
    await expect(form.getByText(workspace, { exact: true })).toBeVisible()
    await form.getByRole("combobox", { name: "Fork strategy" }).selectOption("native-copy")
    await form.getByRole("button", { name: "Preview and validate snapshot" }).click()
    await expect(form.getByText(/Snapshot validated/)).toBeVisible()
    await form.getByRole("button", { name: "Create independent branch", exact: true }).click()
    await expect(
      form
        .locator('section[aria-live="polite"]')
        .getByText("FIXTURE_COPY_FAILED: Workspace operation fixture", { exact: true }),
    ).toBeVisible()
    await form.getByRole("button", { name: "Retry recoverable operation" }).click()
    await expect.poll(() => retryCount).toBe(1)
    await form.getByRole("button", { name: "Cancel", exact: true }).click()
    await expect.poll(() => cancelCount).toBe(1)
    await form.getByRole("button", { name: "Close", exact: true }).click()

    await page.getByRole("button", { name: "Current branch family", exact: true }).click()
    const graph = page.locator('[data-component="session-graph"]')
    await expect(graph.getByRole("combobox", { name: "Workspace", exact: true })).toHaveValue(workspace)
    await expect(graph.locator("[data-graph-node]")).toHaveCount(2)
    await graph.getByRole("button", { name: "Zoom in", exact: true }).click()
    const zoom = await graph.locator('[data-component="session-graph-canvas"]').getAttribute("data-zoom")
    await graph.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("")
    await expect(graph.locator('[data-graph-node="ses_local_fixture"]')).toBeAttached()
    await expect(graph.locator(`[data-graph-node="${source.id}"]`)).toHaveCount(0)
    await graph.getByRole("combobox", { name: "Workspace", exact: true }).selectOption(workspace)
    await graph.getByRole("button", { name: "Current branch family", exact: true }).click()
    await expect(graph.locator('[data-component="session-graph-canvas"]')).toHaveAttribute("data-zoom", zoom!)
    await graph.getByRole("button", { name: "Go to source anchor", exact: true }).click()
    let anchor = page.getByRole("dialog", { name: "Source anchor message", exact: true })
    await expect(anchor.getByText("Exact scoped legacy anchor", { exact: true })).toBeVisible()
    await anchor.getByRole("button", { name: "Create independent branch", exact: true }).click()
    form = page.getByRole("dialog", { name: "Create independent branch", exact: true })
    await expect(form.getByText(workspace, { exact: true })).toBeVisible()
    await form.getByRole("button", { name: "Close", exact: true }).click()
    store = "v2"
    await page.getByRole("button", { name: "Current branch family", exact: true }).click()
    await graph.getByRole("button", { name: "Refresh graph", exact: true }).click()
    await graph.getByRole("button", { name: "Go to source anchor", exact: true }).click()
    anchor = page.getByRole("dialog", { name: "Source anchor message", exact: true })
    await anchor.getByRole("button", { name: "Search next 100 older messages" }).click()
    await expect(anchor.getByText(/Exact scoped V2 anchor/)).toBeVisible()
    expect(pages).toBe(2)
    await anchor.getByRole("button", { name: "Close", exact: true }).click()
    await page.evaluate(
      ({ server, id }) => {
        localStorage.setItem(
          "opencode.global.dat:session.fork.requests.v1",
          JSON.stringify({
            entries: {
              [JSON.stringify([server, "opencode", id])]: {
                request: {
                  requestID: "legacy-uncertain-request",
                  strategy: "native-copy",
                  anchor: { kind: "end", basis: "local-snapshot" },
                  target: { backend: "native" },
                  expectedSnapshot: "unknown-scope-snapshot",
                },
              },
            },
          }),
        )
      },
      { server: serverUrl, id: source.id },
    )
    await page.reload()
    await expect(page.getByRole("button", { name: "Current branch family", exact: true })).toBeEnabled()
    const legacyPalette = await openPalette(page, "Shift+P")
    await legacyPalette.getByRole("textbox").fill("fork")
    await legacyPalette.getByText("Fork from message", { exact: true }).click()
    form = page.getByRole("dialog", { name: "Create independent branch", exact: true })
    await expect(form.getByRole("alert")).toContainText("older pending request has no workspace identity")
    await expect(form.getByRole("button", { name: "Create independent branch", exact: true })).toBeDisabled()
    expect(requests.filter((request) => request.path.includes("fork-capabilities")).length).toBeGreaterThanOrEqual(2)
    expect(requests.filter((request) => request.path === "/session/graph" && request.workspace === null)).toHaveLength(
      1,
    )
    expect(
      requests
        .filter((request) => request.path !== "/session/graph")
        .every((request) => request.workspace === workspace),
    ).toBe(true)
  })
})
