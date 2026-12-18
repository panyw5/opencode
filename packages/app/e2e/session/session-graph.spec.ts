import { test, expect } from "../fixtures"
import { cleanupSession, seedProjects, waitSessionGraphEntry, withSession } from "../actions"
import { sessionPath } from "../utils"
import type { AssistantMessage, SessionGraphNode, SessionGraphPage } from "@opencode-ai/sdk/v2/client"

test("graph entry does not require the current session to be present in sidebar metadata", async ({
  page,
  sdk,
  gotoSession,
}) => {
  await withSession(sdk, "uncached graph source", async (source) => {
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    await page.route(
      (url) => url.pathname === "/session",
      async (route) => {
        if (route.request().method() !== "GET") return route.continue()
        await route.fulfill({ json: [] })
      },
    )
    await page.route(
      (url) => url.pathname === `/session/${source.id}` || url.pathname === `/session/${source.id}/overview`,
      async (route) => {
        await pending
        await route.continue()
      },
    )
    try {
      await gotoSession(source.id)
      await page.getByRole("button", { name: "Current branch family", exact: true }).click()
      await expect(page.getByRole("dialog", { name: "Session graph", exact: true })).toBeVisible()
      release()
      await expect(page.locator(`[data-graph-node="${source.id}"]`)).toBeAttached()
    } finally {
      release()
    }
  })
})

async function gotoGraphSession(
  page: Parameters<typeof seedProjects>[0],
  sdk: Parameters<typeof withSession>[0],
  sessionID: string,
) {
  const session = (await sdk.session.get({ sessionID })).data!
  await seedProjects(page, { directory: session.directory })
  await page.goto(sessionPath(session.directory, sessionID))
  // Graph actions require owner metadata, not the model-selection test driver.
  await waitSessionGraphEntry(page, sessionID)
}

test("automatic assistant fork offers reference only after a known unsupported anchor", async ({ page, sdk }) => {
  await withSession(sdk, "assistant anchor fixture", async (source) => {
    await sdk.session.prompt({
      sessionID: source.id,
      noReply: true,
      model: { providerID: "opencode", modelID: "glm-4.7-free" },
      parts: [{ type: "text", text: "assistant anchor question" }],
    })
    const messages = (await sdk.session.messages({ sessionID: source.id })).data!
    const user = messages[0].info
    const responseID = `${user.id}-response`
    const directory = (await sdk.session.get({ sessionID: source.id })).data!.directory
    const assistant: AssistantMessage = {
      id: responseID,
      sessionID: source.id,
      parentID: user.id,
      role: "assistant",
      time: { created: user.time.created + 1, completed: user.time.created + 2 },
      modelID: "fixture",
      providerID: "fixture",
      mode: "build",
      agent: "build",
      path: { cwd: directory, root: directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }
    await page.route(
      (url) => url.pathname === `/session/${source.id}/overview`,
      async (route) => {
        const response = await route.fetch()
        const overview = await response.json()
        overview.messages = [
          ...messages,
          {
            info: assistant,
            parts: [
              {
                id: "prt_fixture_response",
                messageID: responseID,
                sessionID: source.id,
                type: "text",
                text: "completed assistant fixture",
              },
            ],
          },
        ]
        await route.fulfill({ response, json: overview })
        console.info(`[graph-after-fixture] overview injected rows=${overview.messages.length}`)
      },
    )
    await page.route(
      (url) => url.pathname === `/session/${source.id}/message`,
      (route) =>
        route.fulfill({
          json: [
            ...messages,
            {
              info: assistant,
              parts: [
                {
                  id: "prt_fixture_response",
                  messageID: responseID,
                  sessionID: source.id,
                  type: "text",
                  text: "completed assistant fixture",
                },
              ],
            },
          ],
        }),
    )
    const previews: { strategy: string; anchor: unknown }[] = []
    const creates: unknown[] = []
    await page.route(
      (url) => url.pathname === `/session/${source.id}/fork-preview`,
      async (route) => {
        const request = route.request().postDataJSON()
        previews.push(request)
        if (request.strategy === "context-seed") {
          await route.fulfill({
            json: { snapshot: "snapshot", previewHash: "reference", omissions: ["tool output"], text: "reference text" },
          })
          return
        }
        await route.fulfill({
          status: 409,
          json: { _tag: "SessionForkError", code: "ANCHOR_UNSUPPORTED", message: "Unsupported boundary" },
        })
      },
    )
    await page.route(
      (url) => url.pathname === `/session/${source.id}/fork`,
      async (route) => {
        creates.push(route.request().postDataJSON())
        await route.abort()
      },
    )
    await gotoGraphSession(page, sdk, source.id)
    console.info("[graph-after-fixture] session ready")
    await expect(page.getByText("completed assistant fixture", { exact: true })).toBeVisible()
    await page.getByRole("button", { name: "Branch after this response", exact: true }).click()
    const form = page.getByRole("dialog", { name: "Create independent branch", exact: true })
    const reference = form.getByRole("button", { name: "Choose native OpenCode reference context", exact: true })
    await expect(reference).toBeVisible()
    expect(previews).toHaveLength(1)
    expect(previews[0]).toMatchObject({
      strategy: "native-copy",
      anchor: { kind: "message", store: "legacy", messageID: responseID, side: "after" },
    })
    expect(creates).toHaveLength(0)
    await reference.click()
    await expect(form.getByRole("combobox", { name: "Fork point", exact: true })).toHaveValue(
      `legacy:${responseID}:after`,
    )
    await form.getByRole("button", { name: "Preview and validate snapshot", exact: true }).click()
    await expect(form.getByText("reference text", { exact: true })).toBeVisible()
    await expect(form.getByText("tool output", { exact: true })).toBeVisible()
    const create = form.getByRole("button", { name: "Create independent branch", exact: true })
    await expect(create).toBeDisabled()
    await form.getByRole("checkbox").check()
    await expect(create).toBeEnabled()
    expect(creates).toHaveLength(0)
  })
})

test("home session management opens a global graph without a focus filter", async ({ page, sdk }) => {
  await withSession(sdk, "home graph entry", async (source) => {
    let focus: string | null | undefined
    page.on("request", (request) => {
      if (request.url().includes("/session/graph?")) focus = new URL(request.url()).searchParams.get("focus")
    })
    const session = (await sdk.session.get({ sessionID: source.id })).data!
    await seedProjects(page, { directory: session.directory })
    await page.goto(sessionPath(session.directory, source.id))
    await expect(page.getByRole("button", { name: "Current branch family", exact: true })).toBeEnabled()
    await page.getByRole("button", { name: "Home", exact: true }).click()
    await expect(page.getByRole("heading", { name: "Home", exact: true })).toBeVisible()
    await page
      .getByRole("region", { name: "Recent sessions", exact: true })
      .getByRole("button", { name: "View all", exact: true })
      .click()
    await page.getByRole("dialog").getByRole("button", { name: "Session graph", exact: true }).click()
    const graph = page.locator('[data-component="session-graph"]')
    await graph.getByRole("searchbox").fill(source.id)
    await graph.locator(".session-graph-results").getByRole("button", { name: source.title, exact: true }).click()
    await expect(graph.locator(`[data-graph-node="${source.id}"]`)).toBeAttached()
    expect(focus).toBeNull()
    await expect(graph.getByRole("button", { name: "Current branch family", exact: true })).toBeDisabled()
  })
})

test("graph follows recorded forks, collapses ancestors, restores viewport and reuses tabs", async ({
  page,
  sdk,
  gotoSession,
}) => {
  await withSession(sdk, "graph root", async (a) => {
    const b = (await sdk.session.fork({ sessionID: a.id })).data!
    const c = (await sdk.session.fork({ sessionID: b.id })).data!
    try {
      await sdk.session.update({ sessionID: b.id, title: "graph middle" })
      await sdk.session.update({ sessionID: c.id, title: "graph leaf" })
      await gotoGraphSession(page, sdk, c.id)
      await page.getByRole("button", { name: "Current branch family", exact: true }).click()
      const graph = page.locator('[data-component="session-graph"]')
      const canvas = graph.locator('[data-component="session-graph-canvas"]')
      await expect(graph.locator("[data-graph-node]")).toHaveCount(3)
      await expect(graph.locator('path[data-relation="fork"]')).toHaveCount(2)
      await graph.getByRole("button", { name: "Collapse ancestors", exact: true }).click()
      await expect(graph.locator("[data-graph-node]")).toHaveCount(1)
      await graph.getByRole("button", { name: "Expand ancestors", exact: true }).click()
      await expect(graph.locator("[data-graph-node]")).toHaveCount(3)
      await graph.getByRole("button", { name: "Zoom in", exact: true }).click()
      const zoom = await canvas.getAttribute("data-zoom")
      await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click()
      await page.getByRole("button", { name: "Current branch family", exact: true }).click()
      await expect(canvas).toHaveAttribute("data-zoom", zoom!)
      await graph.getByRole("searchbox").fill("graph root")
      await graph.locator(".session-graph-results").getByRole("button", { name: "graph root", exact: true }).click()
      await expect(graph.getByRole("heading", { name: "graph root", exact: true })).toBeVisible()
      await graph.getByRole("button", { name: "Open session", exact: true }).click()
      await expect(page).toHaveURL(new RegExp(`/session/${a.id}$`))
      await page.getByRole("button", { name: "Current branch family", exact: true }).click()
      await page.locator(`[data-graph-node="${c.id}"]`).getByRole("button", { name: "graph leaf", exact: true }).click()
      await expect(page).toHaveURL(new RegExp(`/session/${c.id}$`))
      await expect(
        page
          .getByRole("toolbar", { name: "Session tabs" })
          .getByRole("button", { name: "graph leaf Close tab", exact: true }),
      ).toHaveCount(1)
    } finally {
      await cleanupSession({ sdk, sessionID: c.id })
      await cleanupSession({ sdk, sessionID: b.id })
    }
  })
})

test("node fork requires preview and explicit seed consent and creates a real independent session", async ({
  page,
  sdk,
  gotoSession,
}) => {
  await withSession(sdk, "graph seed source", async (source) => {
    let targetID: string | undefined
    try {
      await gotoGraphSession(page, sdk, source.id)
      await page.getByRole("button", { name: "Current branch family", exact: true }).click()
      await page.getByRole("button", { name: "Create independent branch", exact: true }).click()
      const form = page.getByRole("dialog", { name: "Create independent branch", exact: true })
      const create = form.getByRole("button", { name: "Create independent branch", exact: true })
      await expect(create).toBeDisabled()
      await form.getByRole("combobox", { name: "Fork strategy", exact: true }).selectOption("context-seed")
      await form.getByRole("button", { name: "Preview and validate snapshot", exact: true }).click()
      await expect(form.getByText("Snapshot validated.", { exact: false })).toBeVisible()
      await expect(create).toBeDisabled()
      await form.getByRole("checkbox").check()
      await create.click()
      await expect(page).not.toHaveURL(new RegExp(`/session/${source.id}$`))
      targetID = page.url().match(/\/session\/(ses_[^/?#]+)/)?.[1]
      expect(targetID).toBeTruthy()
      const target = (await sdk.session.get({ sessionID: targetID! })).data!
      expect(target.parentID).toBeUndefined()
      expect(target.external).toBeUndefined()
      expect(target.channel).toBeUndefined()
      const graph = (await sdk.session.graph({ focus: targetID, relationTypes: "fork" })).data!
      expect(graph.edges.find((edge) => edge.target === targetID)?.strategy).toBe("context-seed")
    } finally {
      if (targetID) await cleanupSession({ sdk, sessionID: targetID })
    }
  })
})

test("narrow graph supports keyboard selection, details switching and native capability explanations", async ({
  page,
  sdk,
  gotoSession,
}) => {
  await withSession(sdk, "narrow graph", async (source) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await gotoGraphSession(page, sdk, source.id)
    await page.getByRole("button", { name: "Current branch family", exact: true }).click()
    const graph = page.locator('[data-component="session-graph"]')
    const canvas = graph.locator('[data-component="session-graph-canvas"]')
    await expect(graph.locator("[data-graph-node]")).toHaveCount(1)
    await canvas.focus()
    const before = Number(await canvas.getAttribute("data-zoom"))
    await canvas.press("+")
    await expect.poll(async () => Number(await canvas.getAttribute("data-zoom"))).toBeGreaterThan(before)
    await canvas.press("Home")
    await graph.getByRole("button", { name: "Node details: narrow graph", exact: true }).click()
    await expect(graph.getByRole("complementary", { name: "Node details" })).toBeVisible()
    await expect(canvas).toBeHidden()
    await expect(graph.getByText(/not negotiated yet/).first()).toBeVisible()
    await graph.getByRole("button", { name: "Show graph", exact: true }).click()
    await expect(canvas).toBeVisible()
    const bounds = await graph.boundingBox()
    expect(bounds!.width).toBeLessThanOrEqual(390)
  })
})

test("ACP graph never advertises negotiated support or silently substitutes context-seed", async ({
  page,
  sdk,
  gotoSession,
}) => {
  const source = (
    await sdk.session.create({
      title: "ACP graph fixture",
      channel: { kind: "acp", advisor: "codex", acpSessionID: "fixture-only-not-a-real-remote-session" },
    })
  ).data!
  try {
    await gotoGraphSession(page, sdk, source.id)
    await page.getByRole("button", { name: "Current branch family", exact: true }).click()
    const graph = page.locator('[data-component="session-graph"]')
    await expect(graph.getByText(/NEGOTIATION_REQUIRED/)).toBeVisible()
    await graph.getByRole("button", { name: "Create independent branch", exact: true }).click()
    const form = page.getByRole("dialog", { name: "Create independent branch", exact: true })
    await form.getByRole("combobox", { name: "Fork strategy", exact: true }).selectOption("acp-native")
    await expect(form.getByText(/Validated at creation, not negotiated yet/)).toBeVisible()
    await expect(form.getByRole("button", { name: "Preview and validate snapshot" })).toBeEnabled()
    await form.getByRole("combobox", { name: "Fork point", exact: true }).selectOption("end:agent-tail")
    await expect(form.getByText(/never silently falls back/)).toBeVisible()
    await expect(form.getByRole("button", { name: "Create independent branch", exact: true })).toBeDisabled()
  } finally {
    await cleanupSession({ sdk, sessionID: source.id })
  }
})

for (const kind of ["cli", "acp"] as const) {
  test(`automatic ${kind.toUpperCase()} fork inherits configuration and locks an unknown result`, async ({ page, sdk }) => {
    const mode = kind === "acp" ? "fixture-mode" : undefined
    const channel = { kind, advisor: "codex" as const, model: "fixture-model", mode }
    const target = { backend: kind, advisor: channel.advisor, model: channel.model, ...(mode ? { mode } : {}) }
    const source = (await sdk.session.create({ title: "Native channel fork fixture", channel })).data!
    try {
      const requests: Array<Record<string, unknown>> = []
      await page.route(
        (url) => url.pathname === `/session/${source.id}/fork-preview`,
        (route) => route.fulfill({ json: { snapshot: "fixture-snapshot", omissions: [] } }),
      )
      await page.route(
        (url) => url.pathname === `/session/${source.id}/fork`,
        async (route) => {
          requests.push(route.request().postDataJSON())
          await route.abort("failed")
        },
      )
      await gotoGraphSession(page, sdk, source.id)
      await page.getByRole("button", { name: "Current branch family", exact: true }).click()
      await page.getByRole("button", { name: "Fork automatically", exact: true }).click()
      const form = page.getByRole("dialog", { name: "Create independent branch", exact: true })
      await expect(form.getByRole("button", { name: "Retry same request", exact: true })).toBeVisible()
      await expect(form.getByRole("button", { name: "Choose native OpenCode reference context", exact: true })).toHaveCount(0)
      expect(requests).toEqual([
        expect.objectContaining({
          strategy: `${kind}-native`,
          anchor: { kind: "end", basis: "local-snapshot" },
          target,
          expectedSnapshot: "fixture-snapshot",
        }),
      ])
    } finally {
      await cleanupSession({ sdk, sessionID: source.id })
    }
  })
}

test("a lost automatic fork response survives closing and reopens with the same idempotency key", async ({
  page,
  sdk,
  gotoSession,
}) => {
  await withSession(sdk, "lost response source", async (source) => {
    const requests: string[] = []
    let targetID: string | undefined
    await page.route(new RegExp(`/session/${source.id}/fork(?:\\?|$)`), async (route) => {
      requests.push(route.request().postDataJSON().requestID)
      if (requests.length !== 1) {
        await route.continue()
        return
      }
      const response = await route.fetch()
      targetID = (await response.json()).id
      await route.abort("failed")
    })
    try {
      await gotoGraphSession(page, sdk, source.id)
      await page.getByRole("button", { name: "Current branch family", exact: true }).click()
      const automatic = page.getByRole("button", { name: "Fork automatically", exact: true })
      await expect(automatic).toBeEnabled()
      await automatic.evaluate((button: HTMLButtonElement) => {
        button.click()
        button.click()
      })
      let form = page.getByRole("dialog", { name: "Create independent branch", exact: true })
      await expect(form.getByRole("alert")).toBeVisible()
      expect(requests).toHaveLength(1)
      await form.getByRole("button", { name: "Close", exact: true }).click()
      await page.reload()
      await page.getByRole("button", { name: "Current branch family", exact: true }).click()
      await automatic.click()
      form = page.getByRole("dialog", { name: "Create independent branch", exact: true })
      await expect(form.getByText(/Request frozen/)).toBeVisible()
      expect(requests).toHaveLength(1)
      await form.getByRole("button", { name: "Retry same request", exact: true }).click()
      await expect(page).toHaveURL(new RegExp(`/session/${targetID}$`))
      expect(requests).toHaveLength(2)
      expect(requests[0]).toBe(requests[1])
      const graph = (await sdk.session.graph({ focus: source.id, relationTypes: "fork" })).data!
      expect(graph.edges.filter((edge) => edge.source === source.id)).toEqual([
        expect.objectContaining({ strategy: "native-copy", anchor: { kind: "end", basis: "local-snapshot" } }),
      ])
    } finally {
      if (targetID) await cleanupSession({ sdk, sessionID: targetID })
    }
  })
})

test("message fork preserves before anchor, inspects the exact source and opens its turn", async ({
  page,
  sdk,
  gotoSession,
}) => {
  await withSession(sdk, "message anchor source", async (source) => {
    let targetID: string | undefined
    try {
      await sdk.session.promptAsync({
        sessionID: source.id,
        noReply: true,
        model: { providerID: "opencode", modelID: "glm-4.7-free" },
        parts: [{ type: "text", text: "source anchor fixture, no model call" }],
      })
      await expect.poll(async () => (await sdk.session.messages({ sessionID: source.id })).data?.length).toBe(1)
      const message = (await sdk.session.messages({ sessionID: source.id })).data![0].info
      await gotoGraphSession(page, sdk, source.id)
      await page.getByText("source anchor fixture, no model call", { exact: true }).hover()
      await page.getByRole("button", { name: "Fork to new session", exact: true }).click()
      await expect(page).not.toHaveURL(new RegExp(`/session/${source.id}$`))
      targetID = page.url().match(/\/session\/(ses_[^/?#]+)/)?.[1]
      expect(targetID).toBeTruthy()
      const graph = (await sdk.session.graph({ focus: targetID, relationTypes: "fork" })).data!
      expect(graph.edges.find((edge) => edge.target === targetID)?.anchor).toEqual({
        kind: "message",
        store: "legacy",
        messageID: message.id,
        side: "before",
      })
      await page.getByRole("button", { name: "Current branch family", exact: true }).click()
      await page.getByRole("button", { name: "Go to source anchor", exact: true }).click()
      const anchor = page.getByRole("dialog", { name: "Source anchor message", exact: true })
      await expect(anchor.getByText("source anchor fixture, no model call", { exact: true })).toBeVisible()
      await anchor.getByRole("button", { name: "Open session", exact: true }).click()
      await expect(page).toHaveURL(new RegExp(`/session/${source.id}#message-${message.id}$`))
    } finally {
      if (targetID) await cleanupSession({ sdk, sessionID: targetID })
    }
  })
})

test("bounded graph pages expose all kinds and keep secondary relations opt-in and dashed", async ({
  page,
  sdk,
  gotoSession,
}) => {
  await withSession(sdk, "metadata fixture root", async (source) => {
    // Keep this metadata fixture deterministic: real project enumeration emits
    // project.updated and correctly restarts a paginated graph snapshot.
    const projects = (await sdk.project.list()).data ?? []
    await page.route(
      (url) => url.pathname === "/project",
      (route) => route.fulfill({ json: projects }),
    )
    const kinds = ["native", "acp", "subagent", "consultation", "v2", "unknown"] as const
    const nodes: SessionGraphNode[] = Array.from({ length: 120 }, (_, i) => ({
      id: i === 0 ? source.id : `ses_fixture_${i}`,
      kind: kinds[i % kinds.length],
      access: i === 119 ? "deleted" : "live",
      title: `metadata ${i}`,
      runtime: "unknown",
      openable: i === 0,
      capabilities: { strategies: [], warnings: [], revalidateOnCreate: true },
      unexpanded: { incoming: 0, outgoing: i === 0 ? 119 : 0 },
    }))
    let queryCount = 0
    await page.route("**/session/graph?**", async (route) => {
      queryCount++
      const query = new URL(route.request().url()).searchParams
      const secondary = query.get("relationTypes")?.includes("subagent")
      const second = !!query.get("cursor")
      const rows = second ? nodes.slice(100) : nodes.slice(0, 100)
      const edges = rows
        .filter((node) => node.id !== source.id)
        .map((node, i) => ({
          id: `f:${node.id}`,
          source: source.id,
          target: node.id,
          type: secondary && i % 2 ? ("subagent" as const) : ("fork" as const),
        }))
      const response: SessionGraphPage = {
        nodes: rows,
        edges,
        ancestors: [],
        ancestorEdges: [],
        snapshotVersion: "fixture",
        truncated: !second,
        ancestorsTruncated: false,
        nextCursor: second ? undefined : "second",
      }
      await route.fulfill({ json: response })
    })
    await gotoGraphSession(page, sdk, source.id)
    await page.getByRole("button", { name: "Current branch family", exact: true }).click()
    const graph = page.locator('[data-component="session-graph"]')
    await expect(graph.getByText(/100 loaded/)).toBeVisible()
    await graph.getByRole("button", { name: "Load more sessions" }).click()
    await expect(graph.getByText(/120 loaded/)).toBeVisible()
    await graph.getByRole("checkbox", { name: "Subagents", exact: true }).check()
    await expect(graph.locator('path[data-relation="subagent"]').first()).toHaveCSS("stroke-dasharray", "5px, 5px")
    await graph.getByRole("combobox", { name: "Session type", exact: true }).selectOption("consultation")
    await graph.getByRole("searchbox").fill("metadata 3")
    await expect(
      graph.locator(".session-graph-results").getByRole("button", { name: "metadata 3", exact: true }),
    ).toBeVisible()
    expect(queryCount).toBeLessThan(10)
  })
})

test("V2 anchors inspect exact paged messages and unknown remote outcomes cannot be retried", async ({ page, sdk }) => {
  await withSession(sdk, "V2 anchor target", async (target) => {
    const source = (await sdk.session.create({ title: "V2 source fixture" })).data!
    try {
      const directory = (await sdk.session.get({ sessionID: target.id })).data!.directory
      const make = (id: string): SessionGraphNode => ({
        id,
        title: id,
        directory,
        kind: "v2",
        access: "live",
        openable: true,
        runtime: "unknown",
        unexpanded: { incoming: 0, outgoing: 0 },
        capabilities: { strategies: [], warnings: [], revalidateOnCreate: true },
      })
      const response: SessionGraphPage = {
        nodes: [
          { ...make(target.id), fork: { id: "fork_unknown", status: "failed", phase: "remote-requested" } },
          make(source.id),
        ],
        edges: [
          {
            id: "fork_unknown",
            source: source.id,
            target: target.id,
            type: "fork",
            strategy: "context-seed",
            status: "failed",
            anchor: { kind: "message", store: "v2", messageID: "v2_anchor", side: "before" },
          },
        ],
        ancestorEdges: [],
        ancestors: [],
        ancestorsTruncated: false,
        truncated: false,
        snapshotVersion: "fixture",
      }
      await page.route("**/session/graph?**", (route) => route.fulfill({ json: response }))
      await page.route("**/session/fork/fork_unknown**", (route) =>
        route.fulfill({
          json: {
            id: "fork_unknown",
            status: "failed",
            phase: "remote-requested",
            error: { code: "REMOTE_OUTCOME_UNKNOWN", message: "fixture unknown outcome", retryable: true },
            remoteOutcome: "unknown",
            targetBackend: { backend: "acp", advisor: "codex" },
            timeCreated: 1,
          },
        }),
      )
      let messagePages = 0
      await page.route(new RegExp(`/api/session/${source.id}/message(?:\\?|$)`), (route) => {
        messagePages++
        return route.fulfill({
          json:
            messagePages === 1
              ? { items: [], cursor: { next: "older" } }
              : {
                  items: [{ id: "v2_anchor", type: "user", time: { created: 1 }, text: "exact V2 anchor fixture" }],
                  cursor: {},
                },
        })
      })
      await seedProjects(page, { directory })
      await page.goto(sessionPath(directory, target.id))
      await expect(page.getByRole("button", { name: "Current branch family", exact: true })).toBeEnabled()
      await page.getByRole("button", { name: "Current branch family", exact: true }).click()
      const graph = page.locator('[data-component="session-graph"]')
      await expect(graph.getByText(/Remote outcome unknown/)).toBeVisible()
      await expect(graph.getByRole("button", { name: "Retry recoverable operation" })).toBeDisabled()
      await graph.getByRole("button", { name: "Go to source anchor", exact: true }).click()
      const anchor = page.getByRole("dialog", { name: "Source anchor message", exact: true })
      await anchor.getByRole("button", { name: "Search next 100 older messages" }).click()
      await expect(anchor.getByText(/exact V2 anchor fixture/)).toBeVisible()
      expect(messagePages).toBe(2)
    } finally {
      await cleanupSession({ sdk, sessionID: source.id })
    }
  })
})
