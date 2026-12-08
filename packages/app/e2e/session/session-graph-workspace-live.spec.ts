import { readFile } from "node:fs/promises"
import { createOpencodeClient } from "@opencode-ai/sdk/v2/client"
import { test, expect } from "../fixtures"
import { cleanupSession, seedProjects, waitSessionGraphEntry } from "../actions"
import { sessionPath, serverUrl } from "../utils"

const manifestPath = process.env.FORK_GRAPH_WORKSPACE_MANIFEST
test.skip(!manifestPath, "Opt-in isolated authority/controller pair required; no credentials or LLM calls")

test("the controller graph explicitly routes a real workspace fork, source anchor and failed operation", async ({
  page,
}, info) => {
  test.setTimeout(120_000)
  const manifest = JSON.parse(await readFile(manifestPath!, "utf8")) as {
    directory: string
    workspace: string
    replicaURL: string
  }
  expect(new URL(serverUrl).origin).toBe(new URL(manifest.replicaURL).origin)
  const scope = { directory: manifest.directory, workspace: manifest.workspace }
  const client = createOpencodeClient({ baseUrl: serverUrl, directory: scope.directory, throwOnError: true })
  const ids: string[] = []
  const routes: { path: string; workspace: string | null; method: string }[] = []
  page.on("request", (request) => {
    const url = new URL(request.url())
    if (url.origin !== new URL(serverUrl).origin) return
    if (url.pathname === "/session/graph" || url.pathname.includes("/fork") || /\/message\//.test(url.pathname))
      routes.push({ path: url.pathname, workspace: url.searchParams.get("workspace"), method: request.method() })
  })
  const open = async (id: string) => {
    await page.goto(sessionPath(scope.directory, id))
    await waitSessionGraphEntry(page, id)
  }
  try {
    const source = (await client.session.create({ ...scope, title: "Workspace graph UI source" })).data!
    ids.push(source.id)
    const omitted = await client.session.graph(
      { directory: scope.directory, focus: source.id },
      { throwOnError: false },
    )
    expect(omitted.response.status).toBe(409)
    expect(
      (await client.session.graph({ ...scope, focus: source.id })).data?.nodes.some((node) => node.id === source.id),
    ).toBe(true)
    await seedProjects(page, { directory: scope.directory })
    await page.addInitScript(() => {
      ;(window as any).__opencode_e2e = { model: { enabled: true } }
    })
    await open(source.id)
    await page.getByRole("button", { name: "Current branch family", exact: true }).click()
    const graph = page.locator('[data-component="session-graph"]')
    await expect(graph.getByRole("combobox", { name: "Workspace", exact: true })).toHaveValue(scope.workspace)
    await expect(graph.locator(`[data-graph-node="${source.id}"]`)).toBeAttached()
    await graph.getByRole("button", { name: "Create independent branch", exact: true }).click()
    let form = page.getByRole("dialog", { name: "Create independent branch", exact: true })
    await expect(form.getByText(scope.workspace, { exact: true })).toBeVisible()
    await form.getByRole("combobox", { name: "Fork strategy" }).selectOption("native-copy")
    await form.getByRole("button", { name: "Preview and validate snapshot" }).click()
    await expect(form.getByText(/Snapshot validated/)).toBeVisible()
    await form.getByRole("button", { name: "Create independent branch", exact: true }).click()
    await expect(page).not.toHaveURL(new RegExp(`/session/${source.id}$`))
    const first = page.url().match(/\/session\/(ses_[^/?#]+)/)?.[1]!
    expect(first).toBeTruthy()
    ids.push(first)
    const branch = (await client.session.get({ ...scope, sessionID: first })).data!
    expect(branch.workspaceID).toBe(scope.workspace)
    expect(branch.parentID).toBeUndefined()
    expect(branch.fork?.status).toBe("ready")

    const prompt = await client.session.prompt({
      ...scope,
      sessionID: source.id,
      noReply: true,
      model: { providerID: "opencode", modelID: "glm-4.7-free" },
      parts: [{ type: "text", text: "WORKSPACE_SOURCE_ONLY_NO_REPLY" }],
    })
    const messageID = prompt.data!.info.id
    expect((await client.session.messages({ ...scope, sessionID: first })).data).toHaveLength(0)
    const anchored = (
      await client.session.fork({
        ...scope,
        sessionID: source.id,
        requestID: crypto.randomUUID(),
        strategy: "native-copy",
        target: { backend: "native" },
        anchor: { kind: "message", store: "legacy", messageID, side: "before" },
      })
    ).data!
    ids.push(anchored.id)
    await open(anchored.id)
    await page.getByRole("button", { name: "Current branch family", exact: true }).click()
    await graph.getByRole("button", { name: "Go to source anchor", exact: true }).click()
    const anchor = page.getByRole("dialog", { name: "Source anchor message", exact: true })
    await expect(anchor.getByText("WORKSPACE_SOURCE_ONLY_NO_REPLY", { exact: true })).toBeVisible()
    await anchor.getByRole("button", { name: "Create independent branch", exact: true }).click()
    form = page.getByRole("dialog", { name: "Create independent branch", exact: true })
    await expect(form.getByText(scope.workspace, { exact: true })).toBeVisible()
    await form.getByRole("combobox", { name: "Fork strategy" }).selectOption("native-copy")
    await form.getByRole("button", { name: "Preview and validate snapshot" }).click()
    await expect(form.getByText(/Snapshot validated/)).toBeVisible()
    await form.getByRole("button", { name: "Create independent branch", exact: true }).click()
    await expect(page).not.toHaveURL(new RegExp(`/session/${anchored.id}$`))
    const fromAnchor = page.url().match(/\/session\/(ses_[^/?#]+)/)?.[1]!
    expect(fromAnchor).toBeTruthy()
    ids.push(fromAnchor)
    expect((await client.session.get({ ...scope, sessionID: fromAnchor })).data?.workspaceID).toBe(scope.workspace)

    await open(first)
    await page.getByRole("button", { name: "Current branch family", exact: true }).click()
    await graph.getByRole("button", { name: "Create independent branch", exact: true }).click()
    form = page.getByRole("dialog", { name: "Create independent branch", exact: true })
    await form.getByRole("combobox", { name: "Fork strategy" }).selectOption("context-seed")
    await form.getByRole("combobox", { name: "Independent target backend" }).selectOption("acp")
    await form.getByRole("button", { name: "Preview and validate snapshot" }).click()
    await expect(form.getByText(/Snapshot validated/)).toBeVisible()
    await form.getByRole("checkbox").check()
    const failedResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === `/session/${first}/fork` && response.request().method() === "POST",
    )
    await form.getByRole("button", { name: "Create independent branch", exact: true }).click()
    const failure = await (await failedResponse).json()
    expect(failure.forkID).toBeTruthy()
    const operation = (await client.session.forkOperation({ ...scope, forkID: failure.forkID })).data!
    ids.push(operation.targetSessionID)
    expect(operation.status).toBe("failed")
    expect(operation.error?.code).toBe("ADAPTER_UNAVAILABLE")
    await expect(form.getByText("Branch failed", { exact: false })).toBeVisible()
    await form.getByRole("button", { name: "Cancel", exact: true }).click()
    await expect
      .poll(async () => (await client.session.forkOperation({ ...scope, forkID: operation.id })).data?.phase)
      .toBe("cancelled")
    expect((await client.session.get({ ...scope, sessionID: first })).data?.fork?.status).toBe("ready")
    expect(routes.length).toBeGreaterThan(10)
    expect(routes.every((route) => route.workspace === scope.workspace)).toBe(true)
    await info.attach("workspace-controller-proof", {
      body: Buffer.from(
        JSON.stringify({ omittedWorkspace: omitted.response.status, scope, sessions: ids, routes }, null, 2),
      ),
      contentType: "application/json",
    })
    console.info(`[workspace-graph-live] passed sessions=${ids.length} scopedRequests=${routes.length}`)
  } finally {
    for (const id of ids.reverse()) await cleanupSession({ sdk: client, sessionID: id })
  }
})
